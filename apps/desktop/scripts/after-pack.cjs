const path = require('node:path')
const { flipFuses, FuseVersion, FuseV1Options } = require('@electron/fuses')

exports.default = async function afterPack(context) {
  const platform = context.electronPlatformName
  const productFilename = context.packager.appInfo.productFilename
  const binaryPath = platform === 'darwin'
    ? path.join(context.appOutDir, `${productFilename}.app`)
    : platform === 'win32'
      ? path.join(context.appOutDir, `${productFilename}.exe`)
      : path.join(context.appOutDir, productFilename)

  await flipFuses(binaryPath, {
    version: FuseVersion.V1,
    resetAdHocDarwinSignature: platform === 'darwin',
    [FuseV1Options.RunAsNode]: false,
    [FuseV1Options.EnableCookieEncryption]: true,
    [FuseV1Options.EnableNodeOptionsEnvironmentVariable]: false,
    [FuseV1Options.EnableNodeCliInspectArguments]: false,
    [FuseV1Options.OnlyLoadAppFromAsar]: true,
    [FuseV1Options.GrantFileProtocolExtraPrivileges]: false,
  })
}
