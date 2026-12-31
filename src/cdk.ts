import { Construct } from "constructs";
import { Duration, Fn, Lazy, RemovalPolicy, Size, Stack } from "aws-cdk-lib";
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
	type AddBehaviorOptions,
	AllowedMethods,
	CacheCookieBehavior,
	CacheHeaderBehavior,
	CachePolicy,
	CacheQueryStringBehavior,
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
import {
	HttpOrigin,
	type HttpOriginProps,
	S3BucketOrigin,
} from "aws-cdk-lib/aws-cloudfront-origins";
import { createHash } from "node:crypto";
import { readdirSync } from "node:fs";
import { join, relative } from "node:path";
import { fileURLToPath } from "node:url";

import { appPath, assets, base, prerendered } from "MANIFEST_DEST";
import { LogGroup, RetentionDays } from "aws-cdk-lib/aws-logs";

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

function nearestScript(
	regions: { region: string; coords: [number, number] }[],
	behaviorId = "",
) {
	return `
		import cf from "cloudfront";
		var kvs = cf.kvs();
		var REGIONS = ${JSON.stringify(regions.map((r) => [r.region, r.coords[0], r.coords[1]]))};
		var BEHAVIOR_ID = ${JSON.stringify(behaviorId)};
		async function selectNearest(request, prefix, statusCodes) {
			var downSet = {};
			try {
				var raw = await kvs.get("down");
				var items = raw ? raw.split(",") : [];
				for (var k = 0; k < items.length; k++) {
					var entry = items[k];
					if (!entry.includes(":")) downSet[entry] = true;
					else if (BEHAVIOR_ID && entry.startsWith(BEHAVIOR_ID + ":")) downSet[entry.slice(BEHAVIOR_ID.length + 1)] = true;
				}
			} catch (e) {
				if (!e || !String(e).includes("NotFound")) console.log("KVS read error:", e);
			}
			var healthy = [];
			for (var i = 0; i < REGIONS.length; i++) {
				if (!downSet[REGIONS[i][0]]) healthy.push(REGIONS[i]);
			}
			var pool = healthy.length ? healthy : REGIONS;
			var h = request.headers;
			var lat = h["cloudfront-viewer-latitude"] ? parseFloat(h["cloudfront-viewer-latitude"].value) : NaN;
			var lon = h["cloudfront-viewer-longitude"] ? parseFloat(h["cloudfront-viewer-longitude"].value) : NaN;
			var first = pool[0][0];
			var second = pool.length > 1 ? pool[1][0] : null;
			if (!Number.isNaN(lat) && !Number.isNaN(lon)) {
				var rad = 0.017453292519943295;
				var lat1 = lat * rad, lon1 = lon * rad;
				var best1 = Infinity, best2 = Infinity;
				for (var j = 0; j < pool.length; j++) {
					var r = pool[j], lat2 = r[1] * rad;
					var dLat = lat2 - lat1, dLon = r[2] * rad - lon1;
					var a = Math.sin(dLat / 2) ** 2 + Math.cos(lat1) * Math.cos(lat2) * Math.sin(dLon / 2) ** 2;
					if (a < best1) {
						best2 = best1;
						second = first;
						best1 = a;
						first = r[0];
					} else if (a < best2) {
						best2 = a;
						second = r[0];
					}
				}
			}
			if (second && second !== first) {
				cf.createRequestOriginGroup({
					originIds: [
						{ originId: prefix + "-" + first },
						{ originId: prefix + "-" + second }
					],
					failoverCriteria: {
						statusCodes: statusCodes || [500, 502, 503, 504]
					}
				});
			} else {
				cf.selectRequestOriginById(prefix + "-" + first);
			}
		}
	`;
}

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
			lifecycleRules: [
				{
					tagFilters: { expired: "true" },
					expiration: Duration.days(1),
				},
			],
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
			timeout: Duration.seconds(45),
			memorySize: 128,
			environment: { PARAM: this.watchdogConfig.parameterName },
			logGroup: new LogGroup(this, "LogGroup", {
				retention: RetentionDays.ONE_DAY,
				removalPolicy: RemovalPolicy.DESTROY,
			}),
			code: Code.fromInline(`
				const { SSMClient, GetParameterCommand } = require("@aws-sdk/client-ssm");
				const { CloudFrontKeyValueStoreClient, DescribeKeyValueStoreCommand, GetKeyCommand, PutKeyCommand, DeleteKeyCommand } = require("@aws-sdk/client-cloudfront-keyvaluestore");
				require("@aws-sdk/signature-v4a");
				const ssm = new SSMClient({});
				const kvs = new CloudFrontKeyValueStoreClient({});
				const jitter = () => new Promise((r) => setTimeout(r, 1000 + Math.random() * 2000));
				let lastSynced = null;
				let lastReadAt = 0;
				const RECONCILE_MS = 6 * 60 * 60 * 1000;
				exports.handler = async () => {
					const { Parameter } = await ssm.send(new GetParameterCommand({ Name: process.env.PARAM }));
					const cfg = JSON.parse(Parameter?.Value || "{}");
					if (!cfg.kvsArn || !cfg.targets?.length) return;
					const results = await Promise.all(cfg.targets.map(async ({ item, url, headers }) => {
						let down = true;
						const sep = url.includes("?") ? "&" : "?";
						for (let i = 0; i < 3; i++) {
							try {
								const res = await fetch(\`\${url}\${sep}_wd=\${Date.now()}\`, { headers, signal: AbortSignal.timeout(2500) });
								if (res.status === 200) { down = false; break; }
							} catch {}
							if (i < 2) await jitter();
						}
						console.log(\`\${url} [\${item}]: \${down ? "unhealthy" : "healthy"}\`);
						return { item, down };
					}));
					const fingerprint = cfg.kvsArn + "|" + results.map(({ item, down }) => item + ":" + (down ? 1 : 0)).sort().join(",");
					if (fingerprint === lastSynced && Date.now() - lastReadAt < RECONCILE_MS) return;
					for (let i = 0; i < 5; i++) {
						try {
							const { ETag } = await kvs.send(new DescribeKeyValueStoreCommand({ KvsARN: cfg.kvsArn }));
							let raw = "";
							try {
								const res = await kvs.send(new GetKeyCommand({ KvsARN: cfg.kvsArn, Key: "down" }));
								raw = res.Value || "";
							} catch (e) {
								if (e.name !== "ResourceNotFoundException") throw e;
							}
							const current = new Set(raw ? raw.split(",") : []);
							let changed = false;
							for (const { item, down } of results) {
								if (down && !current.has(item)) { current.add(item); changed = true; }
								else if (!down && current.has(item)) { current.delete(item); changed = true; }
							}
							if (!changed) break;
							const next = [...current].sort().join(",");
							if (next) await kvs.send(new PutKeyCommand({ KvsARN: cfg.kvsArn, Key: "down", Value: next, IfMatch: ETag }));
							else if (raw) await kvs.send(new DeleteKeyCommand({ KvsARN: cfg.kvsArn, Key: "down", IfMatch: ETag }));
							break;
						} catch (e) {
							if (i === 4) throw e;
							await jitter();
						}
					}
					lastSynced = fingerprint;
					lastReadAt = Date.now();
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

		const clientDir = fileURLToPath(new URL("./client", import.meta.url));
		const prerenderedDir = fileURLToPath(
			new URL("./prerendered", import.meta.url),
		);
		const currentKeys = [
			...readdirSync(clientDir, { recursive: true, withFileTypes: true })
				.filter((e) => e.isFile())
				.map(
					(e) =>
						`client/${relative(clientDir, join(e.parentPath, e.name)).replace(/\\/g, "/")}`,
				),
			...(prerendered.size
				? readdirSync(prerenderedDir, {
						recursive: true,
						withFileTypes: true,
					})
						.filter((e) => e.isFile())
						.map(
							(e) =>
								`prerendered/${relative(prerenderedDir, join(e.parentPath, e.name)).replace(/\\/g, "/")}`,
						)
				: []),
		];

		const clientDeployment = new BucketDeployment(
			this,
			"ClientBucketDeployment",
			{
				destinationBucket: this.bucket,
				destinationKeyPrefix: "client",
				prune: false,
				ephemeralStorageSize: Size.gibibytes(6),
				memoryLimit: 2048,
				sources: [
					Source.asset(clientDir),
					Source.jsonData("_manifest.json", currentKeys),
				],
				cacheControl: [
					CacheControl.setPublic(),
					CacheControl.maxAge(Duration.days(4)),
					CacheControl.sMaxAge(Duration.days(4)),
					CacheControl.immutable(),
				],
			},
		);

		let prerenderedDeployment: BucketDeployment | undefined;
		if (prerendered.size) {
			prerenderedDeployment = new BucketDeployment(
				this,
				"PrerenderedBucketDeployment",
				{
					destinationBucket: this.bucket,
					destinationKeyPrefix: "prerendered",
					prune: false,
					ephemeralStorageSize: Size.gibibytes(6),
					memoryLimit: 2048,
					sources: [Source.asset(prerenderedDir)],
					cacheControl: [
						CacheControl.setPublic(),
						CacheControl.maxAge(Duration.minutes(20)),
						CacheControl.sMaxAge(Duration.minutes(20)),
					],
				},
			);
		}

		const expireAssets = new LambdaFunction(this, "ExpireAssets", {
			runtime: Runtime.NODEJS_26_X,
			handler: "index.handler",
			timeout: Duration.minutes(5),
			memorySize: 256,
			environment: { BUCKET: this.bucket.bucketName },
			logGroup: new LogGroup(this, "ExpireAssetsLogGroup", {
				retention: RetentionDays.ONE_DAY,
				removalPolicy: RemovalPolicy.DESTROY,
			}),
			code: Code.fromInline(`
				const { S3Client, ListObjectsV2Command, GetObjectCommand, GetObjectTaggingCommand, DeleteObjectTaggingCommand, CopyObjectCommand } = require("@aws-sdk/client-s3");
				const s3 = new S3Client({});
				exports.handler = async () => {
					const Bucket = process.env.BUCKET;
					const manifestRes = await s3.send(new GetObjectCommand({ Bucket, Key: "client/_manifest.json" }));
					const current = new Set(JSON.parse(await manifestRes.Body.transformToString()));
					current.add("client/_manifest.json");
					for (const Prefix of ["client/", "prerendered/"]) {
						let ContinuationToken;
						do {
							const res = await s3.send(new ListObjectsV2Command({ Bucket, Prefix, ContinuationToken }));
							await Promise.all((res.Contents || []).map(async ({ Key }) => {
								if (!Key) return;
								const { TagSet } = await s3.send(new GetObjectTaggingCommand({ Bucket, Key }));
								const isExpired = TagSet?.some((t) => t.Key === "expired" && t.Value === "true");
								if (current.has(Key)) {
									if (isExpired) await s3.send(new DeleteObjectTaggingCommand({ Bucket, Key }));
									return;
								}
								if (isExpired) return;
								await s3.send(new CopyObjectCommand({
									Bucket,
									Key,
									CopySource: Bucket + "/" + Key.split("/").map(encodeURIComponent).join("/"),
									MetadataDirective: "COPY",
									TaggingDirective: "REPLACE",
									Tagging: "expired=true",
								}));
							}));
							ContinuationToken = res.NextContinuationToken;
						} while (ContinuationToken);
					}
				};
			`),
		});

		this.bucket.grantReadWrite(expireAssets);

		const expireTrigger = new AwsCustomResource(this, "ExpireAssetsTrigger", {
			onUpdate: {
				service: "Lambda",
				action: "invoke",
				parameters: { FunctionName: expireAssets.functionName },
				physicalResourceId: PhysicalResourceId.of(
					createHash("sha256")
						.update(JSON.stringify(currentKeys))
						.digest("hex"),
				),
			},
			policy: AwsCustomResourcePolicy.fromStatements([
				new PolicyStatement({
					actions: ["lambda:InvokeFunction"],
					resources: [expireAssets.functionArn],
				}),
			]),
		});
		expireTrigger.node.addDependency(clientDeployment);
		if (prerenderedDeployment) {
			expireTrigger.node.addDependency(prerenderedDeployment);
		}
	}
}

export interface RegionalOriginConfig {
	readonly region: string;
	readonly domainName: string;
	readonly originProps?: Omit<HttpOriginProps, "originId">;
}

export interface AddRegionalBehaviorOptions extends Omit<
	AddBehaviorOptions,
	"functionAssociations"
> {
	readonly origins: RegionalOriginConfig[];
	readonly viewerRequestCode?: string;
	readonly healthCheckPath?: string;
	readonly preferredRegion?: string;
}

export interface SvelteKitGlobalProps {
	readonly locals: SvelteKitLocal[];
	readonly preferredRegion?: string;
	readonly healthCheckPath?: string;
	readonly domainNames?: string[];
	readonly certificate?: ICertificate;
}

export class SvelteKitGlobal extends Construct {
	public readonly cloudFront: Distribution;
	public readonly keyValueStore: KeyValueStore;
	private readonly serverCachePolicy: CachePolicy;
	private lastFunction: Function;
	private readonly behaviorChecks: {
		id: string;
		path: string;
		regions: string[];
	}[] = [];

	constructor(scope: Construct, id: string, props: SvelteKitGlobalProps) {
		super(scope, id);

		if (!props.locals.length) {
			throw new Error("SvelteKitGlobal requires at least one SvelteKitLocal.");
		}

		const regions = props.locals.map((local) => {
			const region = Stack.of(local).region;
			const coords = REGION_COORDS[region];
			if (!coords) {
				throw new Error(`Unsupported or unresolved AWS region: "${region}"`);
			}
			return { local, region, coords };
		});

		if (props.preferredRegion) {
			const idx = regions.findIndex((r) => r.region === props.preferredRegion);
			if (idx > 0) regions.unshift(...regions.splice(idx, 1));
		}

		this.keyValueStore = new KeyValueStore(this, "KeyValueStore");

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

		this.serverCachePolicy = new CachePolicy(this, "ServerGeoCachePolicy", {
			minTtl: Duration.seconds(0),
			defaultTtl: Duration.seconds(0),
			maxTtl: Duration.seconds(1),
			headerBehavior: CacheHeaderBehavior.allowList(
				"Authorization",
				"CloudFront-Viewer-Latitude",
				"CloudFront-Viewer-Longitude",
			),
			cookieBehavior: CacheCookieBehavior.all(),
			queryStringBehavior: CacheQueryStringBehavior.all(),
		});

		const nearestLogic = nearestScript(regions);

		const routeServer = new Function(this, "RouteServer", {
			runtime: FunctionRuntime.JS_2_0,
			keyValueStore: this.keyValueStore,
			code: FunctionCode.fromInline(`
				${nearestLogic}
				async function handler(event) {
					var req = event.request;
					if (req.headers.host) req.headers["x-forwarded-host"] = { value: req.headers.host.value };
					var pin = req.headers["x-watchdog-region"];
					if (pin) {
						delete req.headers["x-watchdog-region"];
						if (REGIONS.some(r => r[0] === pin.value)) {
							cf.selectRequestOriginById("fn-" + pin.value);
							return req;
						}
					}
					await selectNearest(req, "fn", [502, 503, 504]);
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
		this.lastFunction = routeClient;

		const oac = new S3OriginAccessControl(this, "S3Oac", {
			signing: Signing.SIGV4_ALWAYS,
		});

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
					originAccessControl: oac,
				},
			),
		}));

		const fnOrigin = origins[0].fn;
		const s3Origin = origins[0].s3;

		const serverBehavior = {
			viewerProtocolPolicy: ViewerProtocolPolicy.REDIRECT_TO_HTTPS,
			originRequestPolicy: OriginRequestPolicy.ALL_VIEWER_EXCEPT_HOST_HEADER,
			allowedMethods: AllowedMethods.ALLOW_ALL,
			cachePolicy: this.serverCachePolicy,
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
			routePrerendered.node.addDependency(this.lastFunction);
			this.lastFunction = routePrerendered;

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

		const checkPath = (props.healthCheckPath ?? "/").replace(/^\/+/, "");
		const cfDomain =
			props.domainNames?.[0] ?? this.cloudFront.distributionDomainName;

		regions.forEach(({ local, region }, i) => {
			const value = Lazy.string({
				produce: () => {
					const targets: {
						item: string;
						url: string;
						headers?: Record<string, string>;
					}[] = [];

					if (regions.length > 1) {
						const offsets = regions.length === 2 ? [1] : [1, 2];
						for (const offset of offsets) {
							const peer = regions[(i + offset) % regions.length];
							targets.push({
								item: peer.region,
								url: `https://${cfDomain}/${checkPath}`,
								headers: { "x-watchdog-region": peer.region },
							});
						}
					}

					for (const check of this.behaviorChecks) {
						if (check.regions.length > 1) {
							check.regions.forEach((peerRegion, j) => {
								if (
									j % regions.length === i ||
									(regions.length > 1 && (j + 1) % regions.length === i)
								) {
									targets.push({
										item: `${check.id}:${peerRegion}`,
										url: `https://${cfDomain}/${check.path}`,
										headers: { "x-watchdog-region": peerRegion },
									});
								}
							});
						}
					}

					return Stack.of(this).toJsonString({
						kvsArn: this.keyValueStore.keyValueStoreArn,
						targets,
					});
				},
			});

			const call = {
				service: "SSM",
				action: "putParameter",
				region,
				parameters: {
					Name: local.watchdogConfig.parameterName,
					Value: value,
					Type: "String",
					Overwrite: true,
				},
				physicalResourceId: PhysicalResourceId.of(`WatchdogCfg-${region}`),
			};
			new AwsCustomResource(this, `WatchdogCfg-${region}`, {
				onUpdate: call,
				policy: AwsCustomResourcePolicy.fromSdkCalls({
					resources: [local.watchdogConfig.parameterArn],
				}),
			});
		});
	}

	public addRegionalBehavior(
		pathPattern: string,
		options: AddRegionalBehaviorOptions,
	) {
		const {
			origins,
			viewerRequestCode,
			healthCheckPath,
			preferredRegion,
			...cfOptions
		} = options;

		if (!origins.length) {
			throw new Error(
				`Behavior "${pathPattern}" requires at least one origin.`,
			);
		}

		const id = `b-${createHash("sha256").update(pathPattern).digest("hex").slice(0, 8)}`;

		const resolved = origins.map((o) => {
			const coords = REGION_COORDS[o.region];
			if (!coords) {
				throw new Error(`Unsupported or unresolved AWS region: "${o.region}"`);
			}
			return { ...o, coords };
		});

		if (preferredRegion) {
			const idx = resolved.findIndex((r) => r.region === preferredRegion);
			if (idx > 0) resolved.unshift(...resolved.splice(idx, 1));
		}

		if (healthCheckPath) {
			this.behaviorChecks.push({
				id,
				path: healthCheckPath.replace(/^\/+/, ""),
				regions: resolved.map((r) => r.region),
			});
		}

		const routeFn = new Function(this, `Route-${id}`, {
			runtime: FunctionRuntime.JS_2_0,
			keyValueStore: this.keyValueStore,
			code: FunctionCode.fromInline(`
				${nearestScript(resolved, healthCheckPath ? id : "")}
				async function handler(event) {
					var req = event.request;
					${viewerRequestCode ?? ""}
					var pin = req.headers["x-watchdog-region"];
					if (pin && REGIONS.some(r => r[0] === pin.value)) {
						delete req.headers["x-watchdog-region"];
						cf.selectRequestOriginById(${JSON.stringify(id)} + "-" + pin.value);
						return req;
					}
					await selectNearest(req, ${JSON.stringify(id)}, [502, 503, 504]);
					return req;
				}
			`),
		});
		routeFn.node.addDependency(this.lastFunction);
		this.lastFunction = routeFn;

		const httpOrigins = resolved.map(({ region, domainName, originProps }) => ({
			region,
			origin: new HttpOrigin(domainName, {
				...originProps,
				originId: `${id}-${region}`,
			}),
		}));

		const behavior: AddBehaviorOptions = {
			viewerProtocolPolicy: ViewerProtocolPolicy.REDIRECT_TO_HTTPS,
			originRequestPolicy: OriginRequestPolicy.ALL_VIEWER_EXCEPT_HOST_HEADER,
			allowedMethods: AllowedMethods.ALLOW_ALL,
			cachePolicy: this.serverCachePolicy,
			...cfOptions,
			functionAssociations: [
				{
					eventType: FunctionEventType.VIEWER_REQUEST,
					function: routeFn,
				},
			],
		};

		this.cloudFront.addBehavior(pathPattern, httpOrigins[0].origin, behavior);

		for (const { region, origin } of httpOrigins.slice(1)) {
			this.cloudFront.addBehavior(
				`/_origins/${id}/${region}`,
				origin,
				behavior,
			);
		}
	}
}
