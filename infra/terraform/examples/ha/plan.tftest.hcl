mock_provider "aws" {}

variables {
  certificate_arn = "arn:aws:acm:us-east-1:111122223333:certificate/00000000-0000-0000-0000-000000000000"
}

run "plans_high_availability_deployment" {
  command = plan
}
