import { join } from 'node:path';
import { flipFuses, FuseV1Options, FuseVersion } from '@electron/fuses';

/**
 * Applies Electron security fuses to the packaged binary (rule 3.2 #1).
 */
export default async function afterPack(context) {
  const platform = context.electronPlatformName;
  const appOutDir = context.appOutDir;
  const productFilename = context.packager.appInfo.productFilename;

  let executablePath;
  if (platform === 'win32') {
    executablePath = join(appOutDir, `${productFilename}.exe`);
  } else if (platform === 'darwin') {
    executablePath = join(appOutDir, `${productFilename}.app`);
  } else {
    executablePath = join(appOutDir, productFilename);
  }

  await flipFuses(executablePath, {
    version: FuseVersion.V1,
    [FuseV1Options.RunAsNode]: false,
    [FuseV1Options.EnableNodeCliInspectArguments]: false,
    [FuseV1Options.EnableCookieEncryption]: true,
    [FuseV1Options.EnableEmbeddedAsarIntegrityValidation]: platform !== 'linux',
    [FuseV1Options.OnlyLoadAppFromAsar]: true,
  });
}
