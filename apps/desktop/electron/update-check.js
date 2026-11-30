export const LATEST_RELEASE_ENDPOINT = 'https://api.github.com/repos/sighnwaive/prismata/releases/latest';

function parseVersion(version) {
  if (typeof version !== 'string') return undefined;

  const match = version.trim().match(
    /^v?(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-((?:0|[1-9]\d*|[0-9A-Za-z-]*[A-Za-z-][0-9A-Za-z-]*)(?:\.(?:0|[1-9]\d*|[0-9A-Za-z-]*[A-Za-z-][0-9A-Za-z-]*))*))?(?:\+[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?$/,
  );
  if (!match) return undefined;

  return {
    core: match.slice(1, 4).map(BigInt),
    prerelease: match[4]?.split('.'),
  };
}

function comparePrereleaseIdentifiers(left, right) {
  const leftIsNumeric = /^\d+$/.test(left);
  const rightIsNumeric = /^\d+$/.test(right);
  if (leftIsNumeric && rightIsNumeric) {
    const leftNumber = BigInt(left);
    const rightNumber = BigInt(right);
    return leftNumber < rightNumber ? -1 : leftNumber > rightNumber ? 1 : 0;
  }
  if (leftIsNumeric !== rightIsNumeric) return leftIsNumeric ? -1 : 1;
  return left < right ? -1 : left > right ? 1 : 0;
}

export function isNewerVersion(installedVersion, latestVersion) {
  const installed = parseVersion(installedVersion);
  const latest = parseVersion(latestVersion);
  if (!installed || !latest) return false;

  for (let index = 0; index < installed.core.length; index += 1) {
    if (latest.core[index] !== installed.core[index]) {
      return latest.core[index] > installed.core[index];
    }
  }

  if (!installed.prerelease || !latest.prerelease) {
    return Boolean(installed.prerelease) && !latest.prerelease;
  }

  const sharedIdentifiers = Math.min(installed.prerelease.length, latest.prerelease.length);
  for (let index = 0; index < sharedIdentifiers; index += 1) {
    const comparison = comparePrereleaseIdentifiers(latest.prerelease[index], installed.prerelease[index]);
    if (comparison !== 0) return comparison > 0;
  }
  return latest.prerelease.length > installed.prerelease.length;
}

export async function fetchLatestRelease(fetchImpl = globalThis.fetch, endpoint = LATEST_RELEASE_ENDPOINT) {
  if (typeof fetchImpl !== 'function') throw new TypeError('A fetch implementation is required');

  const response = await fetchImpl(endpoint, {
    headers: { accept: 'application/vnd.github+json' },
  });
  if (!response?.ok) throw new Error('Unable to fetch the latest Prismata release');

  const release = await response.json();
  if (!release || typeof release.tag_name !== 'string') {
    throw new Error('The latest Prismata release has no version tag');
  }
  if (typeof release.html_url !== 'string') {
    throw new Error('The latest Prismata release has no release page URL');
  }

  let releaseUrl;
  try {
    releaseUrl = new URL(release.html_url);
  } catch {
    throw new Error('The latest Prismata release has an invalid release page URL');
  }

  const expectedPath = `/sighnwaive/prismata/releases/tag/${encodeURIComponent(release.tag_name)}`;
  if (releaseUrl.protocol !== 'https:'
    || releaseUrl.hostname !== 'github.com'
    || releaseUrl.port
    || releaseUrl.username
    || releaseUrl.password
    || releaseUrl.pathname !== expectedPath
    || releaseUrl.search
    || releaseUrl.hash) {
    throw new Error('The latest Prismata release page URL is not the matching Prismata GitHub release');
  }

  return release;
}
