// The registries, over fetch: hex.pm's API and the npm registry's
// packuments. Both come back in one shape per release, so the rest of
// dependency-dr doesn't care which ecosystem it's looking at:
//
//   { version, publishedAt, checksum, publisher, trusted, provenance,
//     installScripts, retired }
//
// `checksum` is what a lockfile holds: the tarball's SHA-256 for Hex, the
// integrity string for npm. `trusted` means the release was published
// from CI over OIDC and not with someone's token.

import { NPM_REGISTRY } from "./npmlock.mjs";

// Publisher names, script commands and retirement messages are whatever
// someone typed into a registry. They go into prompts, pull requests and
// issues inside code spans, so they're kept to one short line with no
// backticks.
const plain = (s) => String(s ?? "").replace(/[`\r\n\t]+/g, " ").trim().slice(0, 200);

const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

export function http({ fetch = globalThis.fetch, sleep = wait, retries = 4, userAgent = "dependency-dr", now = Date.now } = {}) {
  async function request(url, headers = {}) {
    for (let attempt = 0; ; attempt++) {
      const res = await fetch(url, { headers: { "user-agent": userAgent, ...headers }, redirect: "follow" });
      if (res.ok || res.status === 404) return res;
      const retryable = res.status === 429 || res.status >= 500;
      if (!retryable || attempt >= retries - 1) {
        // The body isn't repeated: it goes to logs and job summaries.
        const err = new Error(`${res.status} from ${new URL(url).host}${new URL(url).pathname}`);
        err.status = res.status;
        throw err;
      }
      const after = Number(res.headers.get("retry-after"));
      const reset = Number(res.headers.get("x-ratelimit-reset")) * 1000 - now();
      const asked = after > 0 ? after * 1000 : res.status === 429 && reset > 0 ? reset : 0;
      await sleep(Math.min(asked || 1000 * 2 ** attempt, 65_000));
    }
  }

  return {
    // Null on a 404.
    async json(url, headers) {
      const res = await request(url, { accept: "application/json", ...headers });
      return res.status === 404 ? null : res.json();
    },

    async bytes(url, { maxBytes }) {
      const res = await request(url);
      if (res.status === 404) throw new Error(`404 from ${new URL(url).host}${new URL(url).pathname}`);
      if (Number(res.headers.get("content-length")) > maxBytes) throw new Error(`the download is bigger than ${maxBytes} bytes`);
      const body = Buffer.from(await res.arrayBuffer());
      if (body.length > maxBytes) throw new Error(`the download is bigger than ${maxBytes} bytes`);
      return body;
    },
  };
}

const HEX_NAME = /^[a-z][a-z0-9_]*$/;
const HEX_VERSION = /^[0-9A-Za-z.+-]+$/;

export function hexClient({ http, api = "https://hex.pm/api", repo = "https://repo.hex.pm" }) {
  const check = (name, version) => {
    if (!HEX_NAME.test(name)) throw new Error(`${JSON.stringify(name)} isn't a Hex package name`);
    if (version !== undefined && !HEX_VERSION.test(version)) throw new Error(`${JSON.stringify(version)} isn't a version`);
  };
  return {
    async package(name) {
      check(name);
      const p = await http.json(`${api}/packages/${name}`);
      if (!p) return null;
      const links = Object.values(p.meta?.links ?? {}).map(String);
      return {
        name,
        sourceUrl: links.find((l) => /github\.com/.test(l)) ?? links[0] ?? "",
        releases: (p.releases ?? []).map((r) => ({ version: r.version, publishedAt: r.inserted_at, retired: Boolean(p.retirements?.[r.version]) })),
      };
    },

    async release(name, version) {
      check(name, version);
      const r = await http.json(`${api}/packages/${name}/releases/${version}`);
      if (!r) return null;
      return {
        version: r.version,
        publishedAt: r.inserted_at,
        checksum: String(r.checksum ?? "").toLowerCase(),
        publisher: plain(r.publisher?.username),
        trusted: Boolean(r.oidc_claims),
        provenance: false,
        installScripts: {},
        retired: r.retirement ? plain(r.retirement.message || r.retirement.reason || "retired") : null,
        // The apps this release can't do without, which are the keys its
        // requirements have in a mix.lock.
        requires: Object.entries(r.requirements ?? {}).filter(([, q]) => !q?.optional).map(([name, q]) => String(q?.app ?? name)).sort(),
      };
    },

    tarball(name, version) {
      check(name, version);
      return `${repo}/tarballs/${name}-${version}.tar`;
    },
  };
}

const NPM_NAME = /^(@[A-Za-z0-9-~][A-Za-z0-9-._~]*\/)?[A-Za-z0-9-~][A-Za-z0-9-._~]*$/;
const INSTALL_SCRIPTS = ["preinstall", "install", "postinstall"];

function npmRelease(v, time) {
  const scripts = {};
  for (const name of INSTALL_SCRIPTS) if (typeof v.scripts?.[name] === "string") scripts[name] = plain(v.scripts[name]);
  return {
    version: v.version,
    publishedAt: time?.[v.version] ?? "",
    checksum: String(v.dist?.integrity ?? ""),
    publisher: plain(v._npmUser?.name),
    trusted: Boolean(v._npmUser?.trustedPublisher),
    provenance: Boolean(v.dist?.attestations?.provenance),
    installScripts: scripts,
    retired: v.deprecated ? plain(v.deprecated) : null,
  };
}

export function npmClient({ http, registry = NPM_REGISTRY }) {
  return {
    async packument(name) {
      if (!NPM_NAME.test(name)) throw new Error(`${JSON.stringify(name)} isn't an npm package name`);
      const p = await http.json(`${registry}/${name.replace("/", "%2f")}`);
      if (!p) return null;
      const versions = new Map(Object.values(p.versions ?? {}).map((v) => [v.version, npmRelease(v, p.time)]));
      const repository = typeof p.repository === "string" ? p.repository : p.repository?.url;
      return {
        name,
        latest: p["dist-tags"]?.latest ?? "",
        sourceUrl: String(repository ?? ""),
        versions,
        releases: [...versions.values()].map((v) => ({ version: v.version, publishedAt: v.publishedAt, retired: Boolean(v.retired) })),
      };
    },
  };
}
