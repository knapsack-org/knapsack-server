import serverlessExpress from '@codegenie/serverless-express';
import type { APIGatewayProxyEventV2, APIGatewayProxyResultV2, Context, Handler } from 'aws-lambda';
import { createApiApp } from './bootstrap';

type HttpHandler = Handler<APIGatewayProxyEventV2, APIGatewayProxyResultV2>;
let cached: Promise<HttpHandler> | undefined;

/** The Nest app is bootstrapped once per container and cached (NB lambda.ts). A failed init is retried. */
function getHandler(): Promise<HttpHandler> {
  cached ??= createApiApp()
    .then((app) => serverlessExpress({ app: app.getHttpAdapter().getInstance() }) as HttpHandler)
    .catch((err: unknown) => {
      cached = undefined;
      throw err;
    });
  return cached;
}

/** API Gateway HTTP API (payload 2.0) → api. SSE goes through api-stream on AWS (P5). */
export async function handler(event: APIGatewayProxyEventV2, context: Context): Promise<APIGatewayProxyResultV2> {
  const serverless = await getHandler();
  return (await serverless(event, context, () => undefined)) as APIGatewayProxyResultV2;
}
