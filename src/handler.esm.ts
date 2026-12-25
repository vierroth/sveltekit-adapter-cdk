import { Buffer } from "node:buffer";
import { pipeline } from "node:stream/promises";
import type { APIGatewayProxyEventV2, Context } from "aws-lambda";
import { server } from "SERVER_DEST";

const HOP_BY_HOP = new Set([
	"connection",
	"transfer-encoding",
	"keep-alive",
	"proxy-authenticate",
	"proxy-authorization",
	"te",
	"trailer",
	"upgrade",
	"content-length",
]);

const parseConnection = (header?: string | null) =>
	new Set(
		header ? header.split(",").map((name) => name.trim().toLowerCase()) : [],
	);

await server.init({
	env: process.env as Record<string, string>,
});

export const handler = awslambda.streamifyResponse<APIGatewayProxyEventV2>(
	async (event, responseStream, context: Context) => {
		const { method, sourceIp } = event.requestContext.http;
		const headers = event.headers ?? {};

		const proto =
			headers["x-forwarded-proto"]?.split(",")[0]?.trim() || "https";
		const host =
			headers["x-forwarded-host"]?.split(",")[0]?.trim() ||
			headers.host ||
			event.requestContext.domainName;

		const url = new URL(
			`${proto}://${host}${event.rawPath}${
				event.rawQueryString ? `?${event.rawQueryString}` : ""
			}`,
		);

		let body: BodyInit | undefined;
		if (method !== "GET" && method !== "HEAD" && event.body != null) {
			body = event.isBase64Encoded
				? Buffer.from(event.body, "base64")
				: event.body;
		}

		const requestHeaders = new Headers();
		const requestConn = parseConnection(headers.connection);

		for (const [k, v] of Object.entries(headers)) {
			const name = k.toLowerCase();
			if (
				typeof v === "string" &&
				!HOP_BY_HOP.has(name) &&
				!requestConn.has(name)
			) {
				requestHeaders.append(name, v);
			}
		}

		if (event.cookies?.length) {
			const existing = requestHeaders.get("cookie");
			const joined = event.cookies.join("; ");
			requestHeaders.set(
				"cookie",
				existing ? `${existing}; ${joined}` : joined,
			);
		}

		const request = new Request(url, {
			method,
			body,
			headers: requestHeaders,
		});

		const response = await server.respond(request, {
			platform: { event, context },
			getClientAddress: () => sourceIp,
		});

		const responseHeaders: Record<string, string> = {};
		const responseConn = parseConnection(response.headers.get("connection"));

		for (const [k, v] of response.headers) {
			const name = k.toLowerCase();
			if (
				!HOP_BY_HOP.has(name) &&
				!responseConn.has(name) &&
				name !== "set-cookie"
			) {
				responseHeaders[name] = v;
			}
		}

		const stream = awslambda.HttpResponseStream.from(responseStream, {
			statusCode: response.status,
			headers: responseHeaders,
			cookies: response.headers.getSetCookie(),
		});

		stream.write("");

		if (method === "HEAD" || !response.body) {
			await response.body?.cancel();
			stream.end();
			return;
		}

		await pipeline(response.body, stream);
	},
);
