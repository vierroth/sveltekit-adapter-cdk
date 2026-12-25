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
	CfnPermission,
	FunctionUrl,
	FunctionUrlAuthType,
	InvokeMode,
	Runtime,
	type FunctionOptions,
} from "aws-cdk-lib/aws-lambda";
import type { ICertificate } from "aws-cdk-lib/aws-certificatemanager";
import {
	AllowedMethods,
	CachePolicy,
	CfnDistribution,
	Distribution,
	Function,
	FunctionCode,
	FunctionEventType,
	FunctionRuntime,
	FunctionUrlOriginAccessControl,
	HttpVersion,
	IOrigin,
	OriginBase,
	OriginProps,
	OriginRequestHeaderBehavior,
	OriginRequestPolicy,
	S3OriginAccessControl,
	Signing,
	ViewerProtocolPolicy,
} from "aws-cdk-lib/aws-cloudfront";
import { HttpOrigin } from "aws-cdk-lib/aws-cloudfront-origins";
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
			authType: FunctionUrlAuthType.AWS_IAM,
			invokeMode: InvokeMode.RESPONSE_STREAM,
		});

		new CfnPermission(this, "CloudFrontInvokeUrl", {
			action: "lambda:InvokeFunctionUrl",
			functionName: this.functionAlias.functionArn,
			principal: "cloudfront.amazonaws.com",
			sourceAccount: Stack.of(this).account,
			functionUrlAuthType: FunctionUrlAuthType.AWS_IAM,
		});

		const invokePermission = new CfnPermission(
			this,
			"CloudFrontInvokeFunction",
			{
				action: "lambda:InvokeFunction",
				functionName: this.functionAlias.functionArn,
				principal: "cloudfront.amazonaws.com",
				sourceAccount: Stack.of(this).account,
			},
		);
		invokePermission.addPropertyOverride("InvokedViaFunctionUrl", true);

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
					CacheControl.maxAge(Duration.minutes(4)),
					CacheControl.sMaxAge(Duration.minutes(4)),
				],
			});
		}
	}
}

export interface SvelteKitGlobalProps {
	readonly locals: SvelteKitLocal[];
	readonly domainNames?: string[];
	readonly certificate?: ICertificate;
}

class RegionalBucketOrigin extends OriginBase {
	constructor(domainName: string, props: OriginProps) {
		super(domainName, props);
	}
	protected renderS3OriginConfig(): CfnDistribution.S3OriginConfigProperty {
		return { originAccessIdentity: "" };
	}
}

export class SvelteKitGlobal extends Construct {
	public readonly cloudFront: Distribution;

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

		const fnOac = new FunctionUrlOriginAccessControl(this, "FnOac", {
			signing: Signing.SIGV4_ALWAYS,
		});
		const s3Oac = new S3OriginAccessControl(this, "S3Oac", {
			signing: Signing.SIGV4_ALWAYS,
		});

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
            var REGIONS = ${JSON.stringify(regions.map((r) => [r.region, r.coords[0], r.coords[1]]))};
            function selectNearest(request, prefix) {
                var h = request.headers;
                var latH = h["cloudfront-viewer-latitude"];
                var lonH = h["cloudfront-viewer-longitude"];
                if (!latH || !lonH) return;
                var rad = 0.017453292519943295;
                var lat1 = parseFloat(latH.value) * rad;
                var lon1 = parseFloat(lonH.value) * rad;
                var best = REGIONS[0][0], bestDist = Infinity;
                for (var i = 0; i < REGIONS.length; i++) {
                    var reg = REGIONS[i], lat2 = reg[1] * rad;
                    var dLat = lat2 - lat1, dLon = reg[2] * rad - lon1;
                    var a = Math.sin(dLat / 2) ** 2 + Math.cos(lat1) * Math.cos(lat2) * Math.sin(dLon / 2) ** 2;
                    if (a < bestDist) { bestDist = a; best = reg[0]; }
                }
                cf.selectRequestOriginById(prefix + "-" + best);
            }
        `;

		const routeServer = new Function(this, "RouteServer", {
			runtime: FunctionRuntime.JS_2_0,
			code: FunctionCode.fromInline(`
                ${nearestLogic}
                function handler(event) {
                    var req = event.request;
                    if (req.headers.host) req.headers["x-forwarded-host"] = { value: req.headers.host.value };
                    selectNearest(req, "fn");
                    return req;
                }
            `),
		});

		const routeClient = new Function(this, "RouteClient", {
			runtime: FunctionRuntime.JS_2_0,
			code: FunctionCode.fromInline(`
                ${nearestLogic}
                function handler(event) {
                    var req = event.request;
                    req.uri = "/client" + req.uri;
                    selectNearest(req, "s3");
                    return req;
                }
            `),
		});
		routeClient.node.addDependency(routeServer);

		const origins = regions.map(({ local, region }) => ({
			fn: new HttpOrigin(Fn.select(2, Fn.split("/", local.functionUrl.url)), {
				originId: `fn-${region}`,
				originAccessControlId: fnOac.originAccessControlId,
			}),
			s3: new RegionalBucketOrigin(local.bucket.bucketRegionalDomainName, {
				originId: `s3-${region}`,
				originAccessControlId: s3Oac.originAccessControlId,
			}),
		}));
		const fnOrigin = origins[0].fn;
		const s3Origin = origins[0].s3;

		this.cloudFront = new Distribution(this, "CloudFront", {
			domainNames: props.domainNames,
			certificate: props.certificate,
			httpVersion: HttpVersion.HTTP2_AND_3,
			defaultBehavior: {
				origin: fnOrigin,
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
			},
		});

		const dist = this.cloudFront as unknown as {
			addOrigin(origin: IOrigin): string;
		};
		for (const { fn, s3 } of origins.slice(1)) {
			dist.addOrigin(fn);
			dist.addOrigin(s3);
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
				code: FunctionCode.fromInline(`
                    ${nearestLogic}
                    function handler(event) {
                        var req = event.request;
                        var last = req.uri.split("/").pop();
                        if (!last || !last.includes(".")) req.uri += (req.uri.endsWith("/") ? "index" : "") + ".html";
                        req.uri = "/prerendered" + req.uri;
                        selectNearest(req, "s3");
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
	}
}
