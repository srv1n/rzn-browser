import { promises as fs } from 'fs';
import crypto from 'node:crypto';
import path from 'path';
import { standaloneFixtureBuild } from '../extension/fixtureBuild';

type JsonRecord = Record<string, any>;

export const CHROMIUM_EXTENSION_TARGETS = ['chrome', 'edge', 'chromium'] as const;
export const EXTENSION_BUILD_TARGETS = ['chrome', 'edge', 'chromium'] as const;
export const RZN_NATIVE_HOST_NAME = 'com.rzn.browser.broker';
export const RZN_DEV_EXTENSION_ID = 'bogjdnehdficgkhklinmnbgiiofbamji';
export const RZN_DEV_EXTENSION_ORIGIN = `chrome-extension://${RZN_DEV_EXTENSION_ID}/`;

export type ExtensionBuildTarget = (typeof EXTENSION_BUILD_TARGETS)[number];

type BuildOptions = {
  rootDir?: string;
  distSourceDir?: string;
  distRootDir?: string;
  copyFiles?: boolean;
  buildSignature?: string;
  standaloneFixture?: boolean;
};

export function deepMerge(target: JsonRecord, source: JsonRecord): JsonRecord {
  for (const key of Object.keys(source)) {
    const value = source[key];
    if (value && typeof value === 'object' && !Array.isArray(value)) {
      target[key] = deepMerge(target[key] || {}, value);
    } else {
      target[key] = value;
    }
  }
  return target;
}

export function buildManifest(base: JsonRecord, overrides: JsonRecord): JsonRecord {
  return deepMerge(structuredClone(base), structuredClone(overrides));
}

export function buildMetadataForTarget(
  browser: ExtensionBuildTarget,
  buildSignatureValue = buildSignature()
): JsonRecord {
  return {
    schema_version: 1,
    extension_target: browser,
    browser_family:
      (CHROMIUM_EXTENSION_TARGETS as readonly string[]).includes(browser) ? 'chromium' : browser,
    extension_id: RZN_DEV_EXTENSION_ID,
    extension_origin: RZN_DEV_EXTENSION_ORIGIN,
    native_host_name: RZN_NATIVE_HOST_NAME,
    build_signature: buildSignatureValue,
  };
}

export function buildSignature(): string {
  const value = process.env.RZN_BUILD_SIGNATURE?.trim();
  return value && value.length > 0 ? value : 'dev-unknown';
}

/**
 * Returns a Chrome-valid build version for UTC timestamp signatures emitted by
 * extension/build.sh. Chrome compares every numeric component, so this keeps
 * successive timestamp builds ordered while making an unpacked reload observe
 * a new manifest version.
 *
 * Release signatures (for example, v1.2.3) intentionally return undefined:
 * their manifest version is synchronized by scripts/release/sync_versions.py.
 */
export function chromeManifestVersionForBuildSignature(signature: string): string | undefined {
  const match = /^(\d{4})(\d{2})(\d{2})T(\d{2})(\d{2})(\d{2})Z$/.exec(signature);
  if (!match) return undefined;

  const [, yearText, monthText, dayText, hourText, minuteText, secondText] = match;
  const year = Number(yearText);
  const month = Number(monthText);
  const day = Number(dayText);
  const hour = Number(hourText);
  const minute = Number(minuteText);
  const second = Number(secondText);
  const timestamp = new Date(Date.UTC(year, month - 1, day, hour, minute, second));
  if (
    timestamp.getUTCFullYear() !== year ||
    timestamp.getUTCMonth() !== month - 1 ||
    timestamp.getUTCDate() !== day ||
    timestamp.getUTCHours() !== hour ||
    timestamp.getUTCMinutes() !== minute ||
    timestamp.getUTCSeconds() !== second
  ) {
    return undefined;
  }

  return `${year}.${month * 100 + day}.${hour * 100 + minute}.${second}`;
}

export function chromeExtensionIdFromManifestKey(key: string): string {
  const der = Buffer.from(key, 'base64');
  const digest = crypto.createHash('sha256').update(der).digest();
  return [...digest.subarray(0, 16)]
    .map((byte) => String.fromCharCode(97 + (byte >> 4)) + String.fromCharCode(97 + (byte & 0x0f)))
    .join('');
}

export async function buildManifestForTarget(
  browser: ExtensionBuildTarget,
  rootDir = process.cwd()
): Promise<JsonRecord> {
  const basePath = path.join(rootDir, 'extension', 'src', 'manifest.base.json');
  const browserPath = path.join(rootDir, 'extension', 'src', `manifest.${browser}.json`);
  const base = JSON.parse(await fs.readFile(basePath, 'utf8'));
  const overrides = JSON.parse(await fs.readFile(browserPath, 'utf8'));
  return buildManifest(base, overrides);
}

export async function buildFor(browser: ExtensionBuildTarget, options: BuildOptions = {}) {
  const rootDir = options.rootDir ?? process.cwd();
  const distRootDir = options.distRootDir ?? path.join(rootDir, 'extension');
  const distDir = path.join(distRootDir, browser);
  const buildSignatureValue = options.buildSignature ?? buildSignature();
  const merged = await buildManifestForTarget(browser, rootDir);
  // A separate, unpublished experiment. Never change the reference build or
  // the original whole-job capability measurement based on this flag alone.
  if (process.env.RZN_WHOLE_JOB_DEMO === '1' && process.env.RZN_PAGE_TEST_BRIDGE_ENABLED === '1' &&
      process.env.RZN_DOCUMENT_CAPTURE === '1') {
    delete merged.content_scripts;
    delete merged.externally_connectable;
  }
  const demo = process.env.RZN_WHOLE_JOB_DEMO === '1';
  const isolated = !options.standaloneFixture && (demo || process.env.RZN_OFFLINE_FIXTURE === '1');
  if (isolated) {
    const variant = demo ? 'whole-job-demo' : 'offline-fixture';
    if (path.resolve(distRootDir) !== path.resolve(rootDir, 'extension/.build', variant, 'dist')) {
      throw new Error('Refusing to write a fixture outside its private build directory');
    }
    merged.name = 'RZN (' + variant + ')';
    delete merged.update_url;
    // Stable public keys for private test profiles only; no signing keys are retained.
    merged.key = demo
      ? 'MIIBIjANBgkqhkiG9w0BAQEFAAOCAQ8AMIIBCgKCAQEA4mvIzsVmnq1K255sPTf9guw1a/3/Pp4BmO6m7rElfvhpfPSL9ZKxTD/8Cd9nwUlA0vYYaZYKg7lLBzmOlzgFHwzJqf3qWjuBmQT2fxQUIyRPyhDDk5BTu7GMdnaBnGHzQ6uN3R2L82PAC8OVSy0jnaR6qNR+ILd71Mk1rp47cO0IboYnGWkj3028VHdDIAHXNiYz010TD3eOQ51TC8V2X744pc6scviF4D3jWc88DU0XIYdSXnrk6U3d1ktMu2AKe4nXZxZmEPgxEU6taSWipNkMLZVxOqxAiceFyOFW+Lfea0ZTClM9mvcA3XmC1MlS7OsCOegXl6uFLDIrD3pxnQIDAQAB'
      : 'MIIBIjANBgkqhkiG9w0BAQEFAAOCAQ8AMIIBCgKCAQEAooPpT16L+XnZ6aRRPm+v59DpicgbGNDBb2iAY/YCf3GlP+yBqYQqMudJSWaLMK4qTXqCx3lH+QSBGbSpWM5yGy2n3jfOrzzPDHD2hd1dOJHNjDHPcY6PpXlBMLlieqdVFb1MVGHAC8A0w0Cd0cSpYGJsJ0OBamJlgwfX1vgZJbziPa7CMEoyCooKam3X4wNO6FEYVLNVpG1AvjntlKhV+yGMeftNGj5QURhQotAT4//8aGhFqYdktx9t0aYDEYSJMqYo41M93MnmgM/QkZT9UDV28GreY6EVJi2FNWNft9kxkCp2gYMlyGab+C5ZipUL/PBGQVSxNhTv/OoH/8jpEwIDAQAB';
  }
  if (options.standaloneFixture) {
    merged.name = 'RZN (Standalone Fixture)';
    merged.description = 'An offline fixture for checking a clean standalone install.';
    merged.permissions = ['storage', 'alarms'];
    for (const field of ['key', 'update_url', 'content_scripts', 'externally_connectable',
      'host_permissions', 'optional_permissions', 'optional_host_permissions', 'web_accessible_resources']) {
      delete merged[field];
    }
    merged.content_security_policy.extension_pages += "; connect-src 'self'";
  }
  const cachebusterVersion = (CHROMIUM_EXTENSION_TARGETS as readonly string[]).includes(browser)
    ? chromeManifestVersionForBuildSignature(buildSignatureValue)
    : undefined;
  if (cachebusterVersion) {
    merged.version = cachebusterVersion;
  }
  await fs.rm(distDir, { recursive: true, force: true });
  await fs.mkdir(distDir, { recursive: true });
  if (options.copyFiles !== false) {
    await copyBuiltFiles(browser, options);
  }
  // The fixture has no production key or native host. Do not emit production install metadata.
  if (!options.standaloneFixture && !isolated) {
    await fs.writeFile(
      path.join(distDir, 'rzn-build.json'),
      JSON.stringify(buildMetadataForTarget(browser, buildSignatureValue), null, 2)
    );
  }
  // Last, through a rename: a running extension reloads itself when this file names a new version
  // (extension/src/fleet/self_reload.ts), so it must never see it before the other files.
  const manifestPath = path.join(distDir, 'manifest.json');
  await fs.writeFile(`${manifestPath}.tmp`, JSON.stringify(merged, null, 2));
  await fs.rename(`${manifestPath}.tmp`, manifestPath);
}

async function main() {
  const args = parseCliArgs(process.argv.slice(2));
  await Promise.all(args.targets.map((target) => buildFor(target, args.options)));
}

export async function copyBuiltFiles(browser: ExtensionBuildTarget, options: BuildOptions = {}) {
  const rootDir = options.rootDir ?? process.cwd();
  const distRootDir = options.distRootDir ?? path.join(rootDir, 'extension');
  const distDir = path.join(distRootDir, browser);
  const sourceDir = options.distSourceDir ?? path.join(rootDir, 'extension', 'dist');
  await copyDir(sourceDir, distDir);
}

export async function copyDir(sourceDir: string, targetDir: string) {
  const entries = await fs.readdir(sourceDir, { withFileTypes: true });
  await fs.mkdir(targetDir, { recursive: true });

  for (const entry of entries) {
    const sourcePath = path.join(sourceDir, entry.name);
    const targetPath = path.join(targetDir, entry.name);

    if (entry.isDirectory()) {
      await copyDir(sourcePath, targetPath);
      continue;
    }

    if (entry.isFile()) {
      await fs.copyFile(sourcePath, targetPath);
    }
  }
}

function parseCliArgs(argv: string[]): { targets: ExtensionBuildTarget[]; options: BuildOptions } {
  let target: ExtensionBuildTarget | 'all' = 'all';
  const options: BuildOptions = {};

  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    const next = () => {
      const value = argv[index + 1];
      if (!value) {
        throw new Error(`Missing value for ${arg}`);
      }
      index += 1;
      return value;
    };

    if (arg === '--target') {
      target = parseTarget(next());
    } else if (arg === '--source-dir') {
      options.distSourceDir = path.resolve(next());
    } else if (arg === '--dist-root') {
      options.distRootDir = path.resolve(next());
    } else if (arg === '--build-signature') {
      options.buildSignature = next();
    } else if (arg === '--standalone-fixture') {
      if (!standaloneFixtureBuild) throw new Error('The standalone fixture requires the offline test build flags');
      options.standaloneFixture = true;
    } else if (arg === '--no-copy') {
      options.copyFiles = false;
    } else {
      throw new Error(`Unknown argument ${arg}`);
    }
  }

  const targets =
    target === 'all' ? [...EXTENSION_BUILD_TARGETS] : [target];
  return { targets, options };
}

function parseTarget(value: string): ExtensionBuildTarget | 'all' {
  if (value === 'all') return value;
  if ((EXTENSION_BUILD_TARGETS as readonly string[]).includes(value)) {
    return value as ExtensionBuildTarget;
  }
  throw new Error(
    `Invalid --target ${value}; expected all, ${EXTENSION_BUILD_TARGETS.join(', ')}`
  );
}

if (import.meta.main) {
  main().catch(err => {
    console.error(err);
    process.exit(1);
  });
}
