# yue-publish: finishes a studio recording and uploads it to YouTube as a video (publish/publish.py).
# The API hands it work by writing publish/<source id> to the bucket: the permissions boundary keeps the
# app role from invoking functions, and S3 may. The package is built by publish/build.sh first.

data "archive_file" "publish" {
  type        = "zip"
  source_dir  = "${path.module}/.build/publish"
  output_path = "${path.module}/.build/publish.zip"
  excludes    = ["__pycache__"]
}

resource "aws_cloudwatch_log_group" "publish" {
  name              = "/aws/lambda/yue-publish"
  retention_in_days = 14
}

resource "aws_lambda_function" "publish" {
  function_name    = "yue-publish"
  role             = aws_iam_role.api.arn
  runtime          = "python3.13"
  architectures    = ["arm64"]
  handler          = "publish.main"
  filename         = data.archive_file.publish.output_path
  source_code_hash = data.archive_file.publish.output_base64sha256
  timeout          = 900
  memory_size      = 1769 # one full vCPU
  environment { variables = local.api_env }
  depends_on = [aws_cloudwatch_log_group.publish]
}

# No automatic second run: a failed upload is shown on the recording and retried by the user.
resource "aws_lambda_function_event_invoke_config" "publish" {
  function_name          = aws_lambda_function.publish.function_name
  maximum_retry_attempts = 0
}

resource "aws_lambda_permission" "publish" {
  statement_id   = "bucket"
  action         = "lambda:InvokeFunction"
  function_name  = aws_lambda_function.publish.function_name
  principal      = "s3.amazonaws.com"
  source_arn     = aws_s3_bucket.studio.arn
  source_account = local.account
}

resource "aws_s3_bucket_notification" "studio" {
  bucket = aws_s3_bucket.studio.id
  lambda_function {
    lambda_function_arn = aws_lambda_function.publish.arn
    events              = ["s3:ObjectCreated:*"]
    filter_prefix       = "publish/"
  }
  depends_on = [aws_lambda_permission.publish]
}
