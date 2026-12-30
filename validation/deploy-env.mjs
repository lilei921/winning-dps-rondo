// 仅供隔离测试注入环境，测试进程拦截所有外部请求。
export const deployEnv = {
  WXP_BASE_URL: 'https://ops.example', WXP_API_HOST: 'https://build.example',
  WXP_PRODUCT_NAME: '测试产品', WXP_PRODUCT_BRANCH: 'develop_datafactory', WXP_GROUP_NAME: '测试分组', WXP_ITERATION: '-1',
  WXP_ARTIFACT_ORIGINS: 'http://172.16.7.77:18081', DEPLOY_SERVER: '172.17.1.96',
  DEPLOY_APP_ROOT: '/winning/app', DEPLOY_APP_VERSION: '1.0.1', DEPLOY_LOG_ROOT: '/winning/log',
  DEPLOY_WEB_PORT: '8888', DEPLOY_SSH_USER: 'tester', DEPLOY_MODE: 'auto',
  DEPLOY_SSH_TARGETS: JSON.stringify([
    { module: 'winning-dps-df-frame', port: 51980 },
    { module: 'winning-dps-df-dataintegration-web', web: 'webui-integration' },
  ]),
};
