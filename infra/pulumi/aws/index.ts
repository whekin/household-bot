import * as aws from '@pulumi/aws'
import * as awsx from '@pulumi/awsx'
import * as pulumi from '@pulumi/pulumi'

const config = new pulumi.Config()
const awsConfig = new pulumi.Config('aws')
const region = awsConfig.get('region') || aws.getRegionOutput().name
const accountId = aws.getCallerIdentityOutput().accountId

const appName = config.get('appName') ?? 'household'
const environment = config.get('environment') ?? pulumi.getStack()
const tags = {
  Project: appName,
  Environment: environment,
  ManagedBy: 'Pulumi'
}

const publicApiHostname = config.require('publicApiHostname')
const publicMiniappHostname = config.require('publicMiniappHostname')
const miniAppAllowedOrigins = config.getObject<string[]>('miniAppAllowedOrigins') ?? [
  `https://${publicMiniappHostname}`
]
const miniAppUrl = config.get('miniAppUrl') ?? `https://${publicMiniappHostname}`
const logLevel = config.get('logLevel') ?? 'info'
const assistantModel = config.get('assistantModel') ?? 'gpt-6.1-terra'
const scheduledDispatchGroupName =
  config.get('scheduledDispatchGroupName') ?? 'scheduled-dispatches'
const lambdaFunctionName = `${appName}-${environment}-bot`
const scheduledDispatchTargetLambdaArn = pulumi.interpolate`arn:aws:lambda:${region}:${accountId}:function:${lambdaFunctionName}`

const telegramBotToken = config.requireSecret('telegramBotToken')
const telegramWebhookSecret = config.requireSecret('telegramWebhookSecret')
const databaseUrl = config.getSecret('databaseUrl')
const schedulerSharedSecret = config.getSecret('schedulerSharedSecret')
const openaiApiKey = config.getSecret('openaiApiKey')

const ecrRepository = new aws.ecr.Repository(`${appName}-${environment}-bot`, {
  forceDelete: true,
  imageTagMutability: 'MUTABLE',
  imageScanningConfiguration: {
    scanOnPush: true
  },
  tags
})

const botImage = new awsx.ecr.Image(`${appName}-${environment}-bot-image`, {
  repositoryUrl: ecrRepository.repositoryUrl,
  context: '../../../',
  dockerfile: '../../../apps/bot/Dockerfile.lambda',
  platform: 'linux/amd64'
})

const lambdaRole = new aws.iam.Role(`${appName}-${environment}-lambda-role`, {
  assumeRolePolicy: aws.iam.assumeRolePolicyForPrincipal({
    Service: 'lambda.amazonaws.com'
  }),
  tags
})

new aws.iam.RolePolicyAttachment(`${appName}-${environment}-lambda-basic-exec`, {
  role: lambdaRole.name,
  policyArn: 'arn:aws:iam::aws:policy/service-role/AWSLambdaBasicExecutionRole'
})

const schedulerGroup = new aws.scheduler.ScheduleGroup(`${appName}-${environment}-dispatches`, {
  name: scheduledDispatchGroupName,
  tags
})

const schedulerInvokeRole = new aws.iam.Role(`${appName}-${environment}-scheduler-invoke-role`, {
  assumeRolePolicy: aws.iam.assumeRolePolicyForPrincipal({
    Service: 'scheduler.amazonaws.com'
  }),
  tags
})

const secretSpecs = [
  {
    key: 'telegramBotToken',
    name: `${appName}/${environment}/telegram-bot-token`,
    description: 'Telegram bot token for the household bot runtime',
    value: telegramBotToken
  },
  {
    key: 'telegramWebhookSecret',
    name: `${appName}/${environment}/telegram-webhook-secret`,
    description: 'Telegram webhook secret for the household bot runtime',
    value: telegramWebhookSecret
  },
  {
    key: 'databaseUrl',
    name: `${appName}/${environment}/database-url`,
    description: 'Database URL for the household bot runtime',
    value: databaseUrl
  },
  {
    key: 'schedulerSharedSecret',
    name: `${appName}/${environment}/scheduler-shared-secret`,
    description: 'Shared secret used by Supabase Cron reminder calls',
    value: schedulerSharedSecret
  },
  {
    key: 'openaiApiKey',
    name: `${appName}/${environment}/openai-api-key`,
    description: 'OpenAI API key for assistant and parsing features',
    value: openaiApiKey
  }
] as const

const secrets = Object.fromEntries(
  secretSpecs.map(({ key, name, description, value }) => {
    const secret = new aws.secretsmanager.Secret(`${appName}-${environment}-${key}`, {
      name,
      description,
      recoveryWindowInDays: 0,
      tags
    })

    if (value) {
      new aws.secretsmanager.SecretVersion(`${appName}-${environment}-${key}-version`, {
        secretId: secret.id,
        secretString: value
      })
    }

    return [key, secret]
  })
) as Record<(typeof secretSpecs)[number]['key'], aws.secretsmanager.Secret>

const bucket = new aws.s3.BucketV2(`${appName}-${environment}-miniapp`, {
  bucket: `${appName}-${environment}-miniapp`,
  tags
})

new aws.s3.BucketOwnershipControls(`${appName}-${environment}-miniapp-ownership`, {
  bucket: bucket.id,
  rule: {
    objectOwnership: 'BucketOwnerPreferred'
  }
})

new aws.s3.BucketPublicAccessBlock(`${appName}-${environment}-miniapp-public-access`, {
  bucket: bucket.id,
  blockPublicAcls: false,
  blockPublicPolicy: false,
  ignorePublicAcls: false,
  restrictPublicBuckets: false
})

new aws.s3.BucketWebsiteConfigurationV2(`${appName}-${environment}-miniapp-website`, {
  bucket: bucket.id,
  indexDocument: {
    suffix: 'index.html'
  },
  errorDocument: {
    key: 'index.html'
  }
})

new aws.s3.BucketPolicy(`${appName}-${environment}-miniapp-policy`, {
  bucket: bucket.id,
  policy: bucket.arn.apply((bucketArn) =>
    JSON.stringify({
      Version: '2012-10-17',
      Statement: [
        {
          Sid: 'AllowPublicRead',
          Effect: 'Allow',
          Principal: '*',
          Action: ['s3:GetObject'],
          Resource: `${bucketArn}/*`
        }
      ]
    })
  )
})

const lambda = new aws.lambda.Function(`${appName}-${environment}-bot`, {
  name: lambdaFunctionName,
  packageType: 'Image',
  imageUri: botImage.imageUri,
  role: lambdaRole.arn,
  memorySize: config.getNumber('memorySize') ?? 1024,
  timeout: config.getNumber('timeout') ?? 30,
  architectures: ['x86_64'],
  environment: {
    variables: {
      NODE_ENV: 'production',
      LOG_LEVEL: logLevel,
      TELEGRAM_BOT_TOKEN: telegramBotToken,
      TELEGRAM_WEBHOOK_SECRET: telegramWebhookSecret,
      TELEGRAM_WEBHOOK_PATH: config.get('telegramWebhookPath') ?? '/webhook/telegram',
      DATABASE_URL: databaseUrl ?? '',
      SCHEDULER_SHARED_SECRET: schedulerSharedSecret ?? '',
      SCHEDULED_DISPATCH_PROVIDER: 'aws-eventbridge',
      AWS_SCHEDULED_DISPATCH_REGION: region,
      AWS_SCHEDULED_DISPATCH_TARGET_LAMBDA_ARN: scheduledDispatchTargetLambdaArn,
      AWS_SCHEDULED_DISPATCH_ROLE_ARN: schedulerInvokeRole.arn,
      AWS_SCHEDULED_DISPATCH_GROUP_NAME: schedulerGroup.name,
      OPENAI_API_KEY: openaiApiKey ?? '',
      MINI_APP_URL: miniAppUrl,
      MINI_APP_ALLOWED_ORIGINS: miniAppAllowedOrigins.join(','),
      ASSISTANT_MODEL: assistantModel
    }
  },
  tags
})

new aws.iam.RolePolicy(`${appName}-${environment}-lambda-scheduler-policy`, {
  role: lambdaRole.id,
  policy: schedulerInvokeRole.arn.apply((schedulerInvokeRoleArn) =>
    JSON.stringify({
      Version: '2012-10-17',
      Statement: [
        {
          Effect: 'Allow',
          Action: ['scheduler:CreateSchedule', 'scheduler:DeleteSchedule', 'scheduler:GetSchedule'],
          Resource: '*'
        },
        {
          Effect: 'Allow',
          Action: ['iam:PassRole'],
          Resource: schedulerInvokeRoleArn
        }
      ]
    })
  )
})

new aws.iam.RolePolicy(`${appName}-${environment}-scheduler-invoke-policy`, {
  role: schedulerInvokeRole.id,
  policy: lambda.arn.apply((lambdaArn) =>
    JSON.stringify({
      Version: '2012-10-17',
      Statement: [
        {
          Effect: 'Allow',
          Action: ['lambda:InvokeFunction'],
          Resource: lambdaArn
        }
      ]
    })
  )
})

const functionUrl = new aws.lambda.FunctionUrl(`${appName}-${environment}-bot-url`, {
  functionName: lambda.name,
  authorizationType: 'NONE',
  cors: {
    allowCredentials: false,
    allowHeaders: ['*'],
    allowMethods: ['*'],
    allowOrigins: miniAppAllowedOrigins,
    exposeHeaders: ['*'],
    maxAge: 300
  }
})

export const botOriginUrl = functionUrl.functionUrl
export const miniAppBucketName = bucket.bucket
export const miniAppWebsiteUrl = pulumi.interpolate`http://${bucket.websiteEndpoint}`
export const cloudflareApiCnameTarget = pulumi
  .output(functionUrl.functionUrl)
  .apply((url) => new URL(url).hostname)
export const cloudflareMiniappCnameTarget = bucket.websiteEndpoint
export const publicApiHostnameOutput = publicApiHostname
export const publicMiniappHostnameOutput = publicMiniappHostname
export const awsRegion = region
export const ecrRepositoryUrl = ecrRepository.repositoryUrl
export const secretIds = {
  telegramBotToken: secrets.telegramBotToken.id,
  telegramWebhookSecret: secrets.telegramWebhookSecret.id,
  databaseUrl: secrets.databaseUrl.id,
  schedulerSharedSecret: secrets.schedulerSharedSecret.id,
  openaiApiKey: secrets.openaiApiKey.id
}

// Chores and the other background jobs must wake even when there are no finance one-shot dispatches.
new aws.scheduler.Schedule(`${appName}-${environment}-background-tick`, {
  groupName: schedulerGroup.name,
  scheduleExpression: 'rate(1 minute)',
  flexibleTimeWindow: { mode: 'OFF' },
  target: {
    arn: lambda.arn,
    roleArn: schedulerInvokeRole.arn,
    input: JSON.stringify({ source: 'household.background-tick' })
  }
})
