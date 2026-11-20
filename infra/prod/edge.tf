# Entry points (PLAN §2, P5): HTTP API for /api/v1/* (REST) and a Function URL for the SSE stream. CloudFront in the
# infrastructure repo (edge branch, P10) is the only intended caller; both check x-origin-verify in code (Q16).

resource "aws_apigatewayv2_api" "http" {
  name          = "knapsack-api"
  description   = "knapsack-server API (origin for CloudFront /api/v1/*)"
  protocol_type = "HTTP"
}

resource "aws_apigatewayv2_integration" "api" {
  api_id                 = aws_apigatewayv2_api.http.id
  integration_type       = "AWS_PROXY"
  integration_uri        = module.fn["api"].alias_arn
  payload_format_version = "2.0"
  timeout_milliseconds   = 15000
}

# CloudFront forwards the full path, so routes keep the /api prefix (plan §17).
resource "aws_apigatewayv2_route" "api" {
  api_id    = aws_apigatewayv2_api.http.id
  route_key = "ANY /api/v1/{proxy+}"
  target    = "integrations/${aws_apigatewayv2_integration.api.id}"
}

resource "aws_lambda_permission" "api" {
  statement_id  = "AllowApiGateway"
  action        = "lambda:InvokeFunction"
  function_name = module.fn["api"].function_name
  qualifier     = "live"
  principal     = "apigateway.amazonaws.com"
  source_arn    = "${aws_apigatewayv2_api.http.execution_arn}/*/*/api/v1/*"
}

resource "aws_cloudwatch_log_group" "api_access" {
  name              = "/aws/apigateway/knapsack-api"
  retention_in_days = 14
}

resource "aws_apigatewayv2_stage" "default" {
  api_id      = aws_apigatewayv2_api.http.id
  name        = "$default"
  auto_deploy = true

  default_route_settings {
    throttling_burst_limit = 20
    throttling_rate_limit  = 10
  }

  access_log_settings {
    destination_arn = aws_cloudwatch_log_group.api_access.arn
    format = jsonencode({
      requestId        = "$context.requestId"
      requestTime      = "$context.requestTime"
      httpMethod       = "$context.httpMethod"
      path             = "$context.path"
      status           = "$context.status"
      latency          = "$context.responseLatency"
      integrationError = "$context.integrationErrorMessage"
    })
  }

  depends_on = [aws_apigatewayv2_route.api]
}

# SSE: response streaming needs a Function URL (P5). Auth NONE because OAC would overwrite Authorization.
resource "aws_lambda_function_url" "stream" {
  function_name      = module.fn["api-stream"].function_name
  qualifier          = "live"
  authorization_type = "NONE"
  invoke_mode        = "RESPONSE_STREAM"
}

resource "aws_lambda_permission" "stream_url" {
  statement_id           = "AllowPublicFunctionUrl"
  action                 = "lambda:InvokeFunctionUrl"
  function_name          = module.fn["api-stream"].function_name
  qualifier              = "live"
  principal              = "*"
  function_url_auth_type = "NONE"
}

resource "aws_lambda_permission" "stream_invoke" {
  statement_id             = "AllowInvokeViaFunctionUrl"
  action                   = "lambda:InvokeFunction"
  function_name            = module.fn["api-stream"].function_name
  qualifier                = "live"
  principal                = "*"
  invoked_via_function_url = true
}
