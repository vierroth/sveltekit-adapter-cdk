import { Construct } from "constructs";
import { Duration, Fn, RemovalPolicy, Size, Stack, Token } from "aws-cdk-lib";
import { Bucket } from "aws-cdk-lib/aws-s3";
import { Effect, PolicyStatement, ServicePrincipal } from "aws-cdk-lib/aws-iam";
import {
	NodejsFunction,
	OutputFormat,
	type BundlingOptions,
} from "aws-cdk-lib/aws-lambda-nodejs";
import {
	BucketDeployment,
	CacheControl,
	Source,
} from "aws-cdk-lib/aws-s3-deployment";
import {
	Alias,
	Code,
	Function as LambdaFunction,
	FunctionUrl,
	FunctionUrlAuthType,
	InvokeMode,
	Runtime,
	type FunctionOptions,
} from "aws-cdk-lib/aws-lambda";
import { Rule, Schedule } from "aws-cdk-lib/aws-events";
import { LambdaFunction as LambdaTarget } from "aws-cdk-lib/aws-events-targets";
import { StringParameter } from "aws-cdk-lib/aws-ssm";
import {
	AwsCustomResource,
	AwsCustomResourcePolicy,
	PhysicalResourceId,
} from "aws-cdk-lib/custom-resources";
import type { ICertificate } from "aws-cdk-lib/aws-certificatemanager";
import {
	AllowedMethods,
	CachePolicy,
	Distribution,
	Function,
	FunctionCode,
	FunctionEventType,
	FunctionRuntime,
	HttpVersion,
	KeyValueStore,
	OriginRequestHeaderBehavior,
	OriginRequestPolicy,
	S3OriginAccessControl,
	Signing,
	ViewerProtocolPolicy,
} from "aws-cdk-lib/aws-cloudfront";
import { HttpOrigin, S3BucketOrigin } from "aws-cdk-lib/aws-cloudfront-origins";
import { fileURLToPath } from "node:url";

import { appPath, assets, base, prerendered } from "MANIFEST_DEST";

const REGION_COORDS: Record<string, [number, number]> = {
	"us-east-1": [39.04, -77.49],
	"us-east-2": [40.09, -82.8],
	"us-west-1": [37.35, -121.96],
	"us-west-2": [45.84, -119.7],
	"ca-central-1": [45.5, -73.57],
	"ca-west-1": [51.05, -114.07],
	"mx-central-1": [20.59, -100.39],
	"sa-east-1": [-23.55, -46.63],
	"sa-west-1": [-33.45, -70.67],
	"eu-west-1": [53.35, -6.26],
	"eu-west-2": [51.51, -0.13],
	"eu-west-3": [48.86, 2.35],
	"eu-central-1": [50.11, 8.68],
	"eu-central-2": [47.38, 8.54],
	"eu-north-1": [59.33, 18.07],
	"eu-south-1": [45.46, 9.19],
	"eu-south-2": [41.65, -0.89],
	"il-central-1": [32.09, 34.78],
	"me-south-1": [26.07, 50.56],
	"me-central-1": [24.45, 54.38],
	"af-south-1": [-33.92, 18.42],
	"ap-east-1": [22.32, 114.17],
	"ap-east-2": [25.03, 121.57],
	"ap-south-1": [19.08, 72.88],
	"ap-south-2": [17.39, 78.49],
	"ap-southeast-1": [1.35, 103.82],
	"ap-southeast-2": [-33.87, 151.21],
	"ap-southeast-3": [-6.21, 106.85],
	"ap-southeast-4": [-37.81, 144.96],
	"ap-southeast-5": [3.14, 101.69],
	"ap-southeast-6": [-36.85, 174.76],
	"ap-southeast-7": [13.76, 100.5],
	"ap-northeast-1": [35.68, 139.76],
	"ap-northeast-2": [37.57, 126.98],
	"ap-northeast-3": [34.69, 135.5],
};

export interface SvelteKitLocalProps extends FunctionOptions {
	readonly runtime?: Runtime;
	readonly bundling?: BundlingOptions;
}

export class SvelteKitLocal extends Construct {
	public readonly function: NodejsFunction;
	public readonly functionAlias: Alias;
	public readonly functionUrl: FunctionUrl;
	public readonly bucket: Bucket;
	public readonly watchdogConfig: StringParameter;

	constructor(scope: Construct, id: string, props: SvelteKitLocalProps = {}) {
		super(scope, id);

		this.function = new NodejsFunction(this, "Server", {
			...props,
			entry: fileURLToPath(new URL("./server/handler.esm.js", import.meta.url)),
			bundling: {
				...props.bundling,
				minify: true,
				sourceMap: false,
				sourcesContent: false,
				metafile: true,
				loader: {
					".node": "file",
					...props.bundling?.loader,
				},
				format: OutputFormat.ESM,
				mainFields: ["module", "main"],
				esbuildArgs: {
					"--conditions": "module",
					...props.bundling?.esbuildArgs,
				},
			},
		});

		this.functionAlias = this.function.addAlias("Live");

		this.functionUrl = this.functionAlias.addFunctionUrl({
			authType: FunctionUrlAuthType.NONE,
			invokeMode: InvokeMode.RESPONSE_STREAM,
		});

		this.bucket = new Bucket(this, "Bucket", {
			removalPolicy: RemovalPolicy.DESTROY,
			autoDeleteObjects: true,
		});

		this.bucket.addToResourcePolicy(
			new PolicyStatement({
				effect: Effect.ALLOW,
				principals: [new ServicePrincipal("cloudfront.amazonaws.com")],
				actions: ["s3:GetObject"],
				resources: [this.bucket.arnForObjects("*")],
				conditions: {
					StringEquals: { "AWS:SourceAccount": Stack.of(this).account },
				},
			}),
		);

		this.watchdogConfig = new StringParameter(this, "WatchdogConfig", {
			stringValue: "{}",
		});

		const watchdog = new LambdaFunction(this, "Watchdog", {
			runtime: Runtime.NODEJS_26_X,
			handler: "index.handler",
			timeout: Duration.seconds(20),
			memorySize: 128,
			environment: { PARAM: this.watchdogConfig.parameterName },
			code: Code.fromInline(`
				const { SSMClient, GetParameterCommand } = require("@aws-sdk/client-ssm");
				const { CloudFrontKeyValueStoreClient, DescribeKeyValueStoreCommand, GetKeyCommand, PutKeyCommand, DeleteKeyCommand } = require("@aws-sdk/client-cloudfront-keyvaluestore");
				require("@aws-sdk/signature-v4a");
				const ssm = new SSMClient({});
				const kvs = new CloudFrontKeyValueStoreClient({});
				const jitter = () => new Promise((r) => setTimeout(r, 1000 + Math.random() * 2000));
				exports.handler = async () => {
					const { Parameter } = await ssm.send(new GetParameterCommand({ Name: process.env.PARAM }));
					const cfg = JSON.parse(Parameter?.Value || "{}");
					if (!cfg.kvsArn || !cfg.targets?.length) return;
					await Promise.all(cfg.targets.map(async ({ region, url }) => {
						let down = true;
						for (let i = 0; i < 3; i++) {
							try {
								const res = await fetch(url, { signal: AbortSignal.timeout(2500) });
								if (res.status === 200) { down = false; break; }
							} catch {}
							if (i < 2) await jitter();
						}
						const Key = "down:" + region;
						for (let i = 0; i < 3; i++) {
							try {
								let currentlyDown = false;
								try {
									await kvs.send(new GetKeyCommand({ KvsARN: cfg.kvsArn, Key }));
									currentlyDown = true;
								} catch (e) {
									if (e.name !== "ResourceNotFoundException") throw e;
								}
								if (down === currentlyDown) break;
								const { ETag } = await kvs.send(new DescribeKeyValueStoreCommand({ KvsARN: cfg.kvsArn }));
								if (down) await kvs.send(new PutKeyCommand({ KvsARN: cfg.kvsArn, Key, Value: "1", IfMatch: ETag }));
								else await kvs.send(new DeleteKeyCommand({ KvsARN: cfg.kvsArn, Key, IfMatch: ETag }));
								break;
							} catch (e) {
								if (i === 2) throw e;
								await jitter();
							}
						}
					}));
				};
			`),
		});

		this.watchdogConfig.grantRead(watchdog);
		watchdog.addToRolePolicy(
			new PolicyStatement({
				actions: [
					"cloudfront-keyvaluestore:DescribeKeyValueStore",
					"cloudfront-keyvaluestore:GetKey",
					"cloudfront-keyvaluestore:PutKey",
					"cloudfront-keyvaluestore:DeleteKey",
				],
				resources: [
					`arn:aws:cloudfront::${Stack.of(this).account}:key-value-store/*`,
				],
			}),
		);

		new Rule(this, "WatchdogRule", {
			schedule: Schedule.rate(Duration.minutes(2)),
			targets: [new LambdaTarget(watchdog)],
		});

		new BucketDeployment(this, "ClientBucketDeployment", {
			destinationBucket: this.bucket,
			destinationKeyPrefix: "client",
			ephemeralStorageSize: Size.gibibytes(6),
			memoryLimit: 2048,
			sources: [
				Source.asset(fileURLToPath(new URL("./client", import.meta.url))),
			],
			cacheControl: [
				CacheControl.setPublic(),
				CacheControl.maxAge(Duration.days(4)),
				CacheControl.sMaxAge(Duration.days(4)),
				CacheControl.immutable(),
			],
		});

		if (prerendered.size) {
			new BucketDeployment(this, "PrerenderedBucketDeployment", {
				destinationBucket: this.bucket,
				destinationKeyPrefix: "prerendered",
				ephemeralStorageSize: Size.gibibytes(6),
				memoryLimit: 2048,
				sources: [
					Source.asset(
						fileURLToPath(new URL("./prerendered", import.meta.url)),
					),
				],
				cacheControl: [
					CacheControl.setPublic(),
					CacheControl.maxAge(Duration.minutes(20)),
					CacheControl.sMaxAge(Duration.minutes(20)),
				],
			});
		}
	}
}

export interface SvelteKitGlobalProps {
	readonly locals: SvelteKitLocal[];
	readonly healthCheckPath?: string;
	readonly domainNames?: string[];
	readonly certificate?: ICertificate;
}

export class SvelteKitGlobal extends Construct {
	public readonly cloudFront: Distribution;
	public readonly keyValueStore: KeyValueStore;

	constructor(scope: Construct, id: string, props: SvelteKitGlobalProps) {
		super(scope, id);

		if (!props.locals.length) {
			throw new Error("SvelteKitGlobal requires at least one SvelteKitLocal.");
		}

		const regions = props.locals.map((local) => {
			const region = Stack.of(local).region;
			const coords = REGION_COORDS[region];
			if (Token.isUnresolved(region) || !coords) {
				throw new Error(`Unsupported or unresolved AWS region: "${region}"`);
			}
			return { local, region, coords };
		});

		this.keyValueStore = new KeyValueStore(this, "KeyValueStore ");

		const s3OriginRequestPolicy = new OriginRequestPolicy(
			this,
			"S3GeoCorsPolicy",
			{
				headerBehavior: OriginRequestHeaderBehavior.allowList(
					"Origin",
					"Access-Control-Request-Method",
					"Access-Control-Request-Headers",
					"CloudFront-Viewer-Latitude",
					"CloudFront-Viewer-Longitude",
				),
			},
		);

		const nearestLogic = `
			import cf from "cloudfront";
			var kvs = cf.kvs();
			var REGIONS = ${JSON.stringify(regions.map((r) => [r.region, r.coords[0], r.coords[1]]))};
			async function selectNearest(request, prefix) {
				var healthy = [];
				for (var i = 0; i < REGIONS.length; i++) {
					var down = false;
					try { down = await kvs.exists("down:" + REGIONS[i][0]); } catch (e) {}
					if (!down) healthy.push(REGIONS[i]);
				}
				var pool = healthy.length ? healthy : REGIONS;
				var h = request.headers;
				var latH = h["cloudfront-viewer-latitude"];
				var lonH = h["cloudfront-viewer-longitude"];
				var best = pool[0][0];
				if (latH && lonH) {
					var rad = 0.017453292519943295;
					var lat1 = parseFloat(latH.value) * rad;
					var lon1 = parseFloat(lonH.value) * rad;
					var bestDist = Infinity;
					for (var j = 0; j < pool.length; j++) {
						var reg = pool[j], lat2 = reg[1] * rad;
						var dLat = lat2 - lat1, dLon = reg[2] * rad - lon1;
						var a = Math.sin(dLat / 2) ** 2 + Math.cos(lat1) * Math.cos(lat2) * Math.sin(dLon / 2) ** 2;
						if (a < bestDist) { bestDist = a; best = reg[0]; }
					}
				}
				cf.selectRequestOriginById(prefix + "-" + best);
			}
		`;

		const routeServer = new Function(this, "RouteServer", {
			runtime: FunctionRuntime.JS_2_0,
			keyValueStore: this.keyValueStore,
			code: FunctionCode.fromInline(`
				${nearestLogic}
				async function handler(event) {
					var req = event.request;
					if (req.headers.host) req.headers["x-forwarded-host"] = { value: req.headers.host.value };
					await selectNearest(req, "fn");
					return req;
				}
			`),
		});

		const routeClient = new Function(this, "RouteClient", {
			runtime: FunctionRuntime.JS_2_0,
			keyValueStore: this.keyValueStore,
			code: FunctionCode.fromInline(`
				${nearestLogic}
				async function handler(event) {
					var req = event.request;
					req.uri = "/client" + req.uri;
					await selectNearest(req, "s3");
					return req;
				}
			`),
		});
		routeClient.node.addDependency(routeServer);

		const origins = regions.map(({ local, region }) => ({
			region,
			fn: new HttpOrigin(Fn.select(2, Fn.split("/", local.functionUrl.url)), {
				originId: `fn-${region}`,
			}),
			s3: S3BucketOrigin.withOriginAccessControl(
				Bucket.fromBucketAttributes(this, `Bucket-${region}`, {
					bucketName: local.bucket.bucketName,
					bucketRegionalDomainName: local.bucket.bucketRegionalDomainName,
					region,
				}),
				{
					originId: `s3-${region}`,
					originAccessControl: new S3OriginAccessControl(this, "S3Oac", {
						signing: Signing.SIGV4_ALWAYS,
					}),
				},
			),
		}));

		const fnOrigin = origins[0].fn;
		const s3Origin = origins[0].s3;

		const serverBehavior = {
			viewerProtocolPolicy: ViewerProtocolPolicy.REDIRECT_TO_HTTPS,
			originRequestPolicy: OriginRequestPolicy.ALL_VIEWER_EXCEPT_HOST_HEADER,
			allowedMethods: AllowedMethods.ALLOW_ALL,
			cachePolicy: CachePolicy.CACHING_DISABLED,
			functionAssociations: [
				{
					eventType: FunctionEventType.VIEWER_REQUEST,
					function: routeServer,
				},
			],
		};

		this.cloudFront = new Distribution(this, "CloudFront", {
			domainNames: props.domainNames,
			certificate: props.certificate,
			httpVersion: HttpVersion.HTTP2_AND_3,
			defaultBehavior: {
				origin: fnOrigin,
				...serverBehavior,
			},
		});

		for (const { region, fn, s3 } of origins.slice(1)) {
			this.cloudFront.addBehavior(`/_origins/fn/${region}`, fn, serverBehavior);
			this.cloudFront.addBehavior(`/_origins/s3/${region}`, s3, serverBehavior);
		}

		const clientBehavior = {
			viewerProtocolPolicy: ViewerProtocolPolicy.REDIRECT_TO_HTTPS,
			originRequestPolicy: s3OriginRequestPolicy,
			allowedMethods: AllowedMethods.ALLOW_GET_HEAD,
			functionAssociations: [
				{ eventType: FunctionEventType.VIEWER_REQUEST, function: routeClient },
			],
		};

		this.cloudFront.addBehavior(`${appPath}/*`, s3Origin, clientBehavior);

		for (const asset of assets) {
			const path = asset.replace(/^\/+/, "");
			if (path.toLowerCase() !== ".ds_store") {
				this.cloudFront.addBehavior(
					`${base ? `${base}/` : "/"}${path}`,
					s3Origin,
					clientBehavior,
				);
			}
		}

		if (prerendered.size) {
			const routePrerendered = new Function(this, "RoutePrerendered", {
				runtime: FunctionRuntime.JS_2_0,
				keyValueStore: this.keyValueStore,
				code: FunctionCode.fromInline(`
					${nearestLogic}
					async function handler(event) {
						var req = event.request;
						var last = req.uri.split("/").pop();
						if (!last || !last.includes(".")) req.uri += (req.uri.endsWith("/") ? "index" : "") + ".html";
						req.uri = "/prerendered" + req.uri;
						await selectNearest(req, "s3");
						return req;
					}
				`),
			});
			routePrerendered.node.addDependency(routeClient);

			const prerenderedBehavior = {
				viewerProtocolPolicy: ViewerProtocolPolicy.REDIRECT_TO_HTTPS,
				originRequestPolicy: s3OriginRequestPolicy,
				allowedMethods: AllowedMethods.ALLOW_GET_HEAD,
				functionAssociations: [
					{
						eventType: FunctionEventType.VIEWER_REQUEST,
						function: routePrerendered,
					},
				],
			};

			for (const path of prerendered) {
				this.cloudFront.addBehavior(path, s3Origin, prerenderedBehavior);
			}
		}

		if (regions.length > 1) {
			const checkPath = (props.healthCheckPath ?? "/").replace(/^\/+/, "");
			regions.forEach(({ local, region }, i) => {
				const offsets = regions.length === 2 ? [1] : [1, 2];
				const targets = offsets.map((offset) => {
					const peer = regions[(i + offset) % regions.length];
					return {
						region: peer.region,
						url: `${peer.local.functionUrl.url}${checkPath}`,
					};
				});
				const call = {
					service: "SSM",
					action: "putParameter",
					region,
					parameters: {
						Name: local.watchdogConfig.parameterName,
						Value: Stack.of(this).toJsonString({
							kvsArn: this.keyValueStore.keyValueStoreArn,
							targets,
						}),
						Type: "String",
						Overwrite: true,
					},
					physicalResourceId: PhysicalResourceId.of(`WatchdogCfg-${region}`),
				};
				new AwsCustomResource(this, `WatchdogCfg-${region}`, {
					onCreate: call,
					onUpdate: call,
					policy: AwsCustomResourcePolicy.fromSdkCalls({
						resources: [local.watchdogConfig.parameterArn],
					}),
				});
			});
		}
	}
}
