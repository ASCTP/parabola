locals {
  tags = merge(
    {
      Project   = "parabola"
      ManagedBy = "terraform"
    },
    var.tags,
  )

  api_port   = 8787
  store_port = 8788

  api_environment = {
    NODE_ENV                      = "production"
    PARABOLA_NETWORK              = var.network
    PARABOLA_ARC_START_BLOCK      = tostring(var.arc_start_block)
    PARABOLA_STELLAR_START_LEDGER = tostring(var.stellar_start_ledger)
  }

  store_environment = {
    NODE_ENV         = "production"
    PARABOLA_NETWORK = var.network
  }

  worker_environment = {
    NODE_ENV                      = "production"
    PARABOLA_NETWORK              = var.network
    PARABOLA_ARC_START_BLOCK      = tostring(var.arc_start_block)
    PARABOLA_STELLAR_START_LEDGER = tostring(var.stellar_start_ledger)
  }

  api_command = [
    "serve",
    "--host",
    "0.0.0.0",
    "--port",
    tostring(local.api_port),
    "--store-dir",
    "/data/transfers",
    "--cursor-dir",
    "/data/cursors",
  ]

  store_command = [
    "store",
    "--host",
    "0.0.0.0",
    "--port",
    tostring(local.store_port),
    "--store-dir",
    "/data/transfers",
    "--cursor-dir",
    "/data/cursors",
  ]

  worker_command = [
    "sync",
    "--watch",
    "--network=${var.network}",
    "--store-dir=/data/transfers",
    "--cursor-dir=/data/cursors",
    "--arc-start-block=${var.arc_start_block}",
    "--stellar-start-ledger=${var.stellar_start_ledger}",
  ]

  additional_secrets = [
    for name, secret in data.aws_secretsmanager_secret.additional : {
      name      = name
      valueFrom = secret.arn
    }
  ]

  api_secrets = concat(
    [
      {
        name      = "PARABOLA_API_TOKEN"
        valueFrom = data.aws_secretsmanager_secret.api_token.arn
      },
      {
        name      = "DATABASE_URL"
        valueFrom = data.aws_secretsmanager_secret.database_url.arn
      },
    ],
    local.additional_secrets,
  )

  store_secrets = concat(
    [
      {
        name      = "PARABOLA_STORE_TOKEN"
        valueFrom = data.aws_secretsmanager_secret.store_token.arn
      },
      {
        name      = "DATABASE_URL"
        valueFrom = data.aws_secretsmanager_secret.database_url.arn
      },
    ],
    local.additional_secrets,
  )

  worker_secrets = concat(
    [
      {
        name      = "DATABASE_URL"
        valueFrom = data.aws_secretsmanager_secret.database_url.arn
      },
    ],
    local.additional_secrets,
  )

  secret_arns = concat(
    [
      data.aws_secretsmanager_secret.api_token.arn,
      data.aws_secretsmanager_secret.store_token.arn,
      data.aws_secretsmanager_secret.database_url.arn,
    ],
    [for secret in data.aws_secretsmanager_secret.additional : secret.arn],
  )

  execution_policy_statements = concat(
    [
      {
        Effect   = "Allow"
        Action   = ["secretsmanager:GetSecretValue"]
        Resource = local.secret_arns
      },
    ],
    var.kms_key_arn == null ? [] : [
      {
        Effect   = "Allow"
        Action   = ["kms:Decrypt"]
        Resource = [var.kms_key_arn]
      },
    ],
  )
}
