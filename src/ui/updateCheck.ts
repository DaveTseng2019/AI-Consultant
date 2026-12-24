// The repo pins 0.0.0 and only CI injects a real version from the tag, so a locally built exe
// carries no comparable number. build-local.mjs stamps the commit beside the exe for that, and
// Settings shows the stamp (app_version_label). isLocalBuild keeps the pinned version out of the
// comparison entirely: such a build reports the newest release but is never offered an update.
/** The pinned placeholder only CI replaces, so a package version still reading it is a local build. */
const PINNED_LOCAL_VERSION = '0.0.0';

export function isLocalBuild(version: string): boolean {
  return version.trim() === PINNED_LOCAL_VERSION;
}

export const DEFAULT_RELEASE_REPO = 'DaveTseng2019/AI-Consultant';

export interface LatestRelease {
  tagName: string;
  htmlUrl: string;
  /** Direct link to the Windows portable zip, on a release that ships one. */
  portableAssetUrl?: string;
  /** Direct link to the Windows NSIS installer, on a release that ships one. */
  installerAssetUrl?: string;
}

const PORTABLE_ASSET_SUFFIX = '-windows-portable.zip';
const INSTALLER_ASSET_SUFFIX = '_x64-setup.exe';

interface ParsedVersion {
  major: number;
  minor: number;
  patch: number;
  prerelease: boolean;
}

function parseVersion(value: string): ParsedVersion | null {
  const match = value.trim().match(/^v?(\d+)(?:\.(\d+))?(?:\.(\d+))?(?:([-+])[0-9A-Za-z.-]+)?$/);
  if (!match) return null;

  return {
    major: Number(match[1]),
    minor: Number(match[2] ?? 0),
    patch: Number(match[3] ?? 0),
    prerelease: match[4] === '-',
  };
}

export function compareVersions(current: string, latest: string): boolean {
  const currentVersion = parseVersion(current);
  const latestVersion = parseVersion(latest);
  if (!currentVersion || !latestVersion) return false;
  if (!currentVersion.prerelease && latestVersion.prerelease) return false;

  if (latestVersion.major !== currentVersion.major) return latestVersion.major > currentVersion.major;
  if (latestVersion.minor !== currentVersion.minor) return latestVersion.minor > currentVersion.minor;
  if (latestVersion.patch !== currentVersion.patch) return latestVersion.patch > currentVersion.patch;
  return currentVersion.prerelease && !latestVersion.prerelease;
}

function isReleaseRepo(value: string): boolean {
  return /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(value);
}

function httpsUrl(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined;
  try {
    return new URL(value).protocol === 'https:' ? value : undefined;
  } catch {
    return undefined;
  }
}

function assetUrl(assets: unknown, suffix: string): string | undefined {
  if (!Array.isArray(assets)) return undefined;

  for (const asset of assets) {
    if (!asset || typeof asset !== 'object') continue;
    const { name, browser_download_url: downloadUrl } = asset as Record<string, unknown>;
    if (typeof name !== 'string' || !name.endsWith(suffix)) continue;
    const url = httpsUrl(downloadUrl);
    if (url) return url;
  }
  return undefined;
}

function releaseFromJson(value: unknown, repo: string): LatestRelease | null {
  if (!value || typeof value !== 'object') return null;
  const release = value as Partial<Record<'tag_name' | 'html_url' | 'assets', unknown>>;
  if (typeof release.tag_name !== 'string' || typeof release.html_url !== 'string') return null;

  if (!parseVersion(release.tag_name)) return null;
  const prefix = 'https://github.com/' + repo + '/releases/tag/';
  if (release.html_url.slice(0, prefix.length).toLowerCase() !== prefix.toLowerCase() ||
      release.html_url.slice(prefix.length) !== release.tag_name) return null;

  const portable = assetUrl(release.assets, PORTABLE_ASSET_SUFFIX);
  const installer = assetUrl(release.assets, INSTALLER_ASSET_SUFFIX);
  return {
    tagName: release.tag_name,
    htmlUrl: release.html_url,
    ...(portable ? { portableAssetUrl: portable } : {}),
    ...(installer ? { installerAssetUrl: installer } : {}),
  };
}

export interface SelfUpdateLane {
  kind: 'portable' | 'installer';
  url: string;
}

/** The in-app install this build can do with this release, or undefined when only the release
 *  page is left. A portable folder takes the zip; a copy the installer put in place takes the
 *  installer. Anything else -- a dmg, an AppImage, a bare exe -- has no lane. */
export function selfUpdateLane(
  build: { portable: boolean; installed: boolean },
  release: Pick<LatestRelease, 'portableAssetUrl' | 'installerAssetUrl'>,
): SelfUpdateLane | undefined {
  if (build.portable) return release.portableAssetUrl ? { kind: 'portable', url: release.portableAssetUrl } : undefined;
  if (build.installed) return release.installerAssetUrl ? { kind: 'installer', url: release.installerAssetUrl } : undefined;
  return undefined;
}

/** A version as the user reads it: the tag form, with its leading "v". The package version has none. */
export function displayVersion(version: string): string {
  const trimmed = version.trim();
  return /^\d/.test(trimmed) ? `v${trimmed}` : trimmed;
}

/** Whether the user chose "Skip this version" for this release. "v1.2.3" and "1.2.3" are the same. */
export function isSkippedVersion(skipped: string, tagName: string): boolean {
  const normalize = (value: string) => value.trim().replace(/^v/i, '');
  return normalize(skipped) !== '' && normalize(skipped) === normalize(tagName);
}

type UpdatePromptKey =
  | 'settings.portableUpdateConfirm'
  | 'settings.installerUpdateConfirm'
  | 'settings.updateInstallNow'
  | 'settings.updateSkipVersion'
  | 'settings.updateLater';

/** The native confirmation for one lane: both versions in the message, and the three answers. */
export function updatePrompt(
  lane: SelfUpdateLane,
  currentVersion: string,
  latestTag: string,
  t: (key: UpdatePromptKey) => string,
): { message: string; install: string; skip: string; later: string } {
  const template = t(lane.kind === 'portable' ? 'settings.portableUpdateConfirm' : 'settings.installerUpdateConfirm');
  return {
    message: template.replace('{current}', displayVersion(currentVersion)).replace('{latest}', displayVersion(latestTag)),
    install: t('settings.updateInstallNow'),
    skip: t('settings.updateSkipVersion'),
    later: t('settings.updateLater'),
  };
}

/** Whether the "Install updates automatically" box refuses a click. It only blocks turning the
 *  option on: settings are shared by every build, so a box ticked on one build can show up on a
 *  build that cannot use it, and it must still be possible to clear it there. */
export function autoUpdateToggleLocked(settings: {
  portable: boolean;
  installed: boolean;
  checkUpdatesOnStartup: boolean;
  autoUpdateOnStartup: boolean;
}): boolean {
  if (settings.autoUpdateOnStartup) return false;
  return (!settings.portable && !settings.installed) || !settings.checkUpdatesOnStartup;
}

export async function fetchLatestRelease(repo = DEFAULT_RELEASE_REPO, signal?: AbortSignal): Promise<LatestRelease | null> {
  if (signal?.aborted || !isReleaseRepo(repo)) return null;

  try {
    const response = await fetch(`https://api.github.com/repos/${repo}/releases/latest`, {
      headers: {
        Accept: 'application/vnd.github+json',
      },
      signal,
    });
    if (!response.ok) return null;

    const data: unknown = await response.json();
    return signal?.aborted ? null : releaseFromJson(data, repo);
  } catch {
    return null;
  }
}
