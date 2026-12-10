# pear-metrics-collector

> Collects opt-in metrics from Pear app installs

A terminal app on [Bare] that reads the metrics logs of one Pear app's installs. The collectors of the app's developer are the only writers of the app's metrics database. The install side is [pear-metrics].

This package is in early development. It announces itself on a DHT topic of the app, so installs can connect to it. If the app token has blind peers, it also finds installs there. If the app has more collectors, it connects to them on the topic and copies the install logs that it misses. It checks that each log starts with a join entry, saves the last sample of each install, and counts installs and their metrics per 5 minutes. It writes these totals to a shared, encrypted database and puts that database on the blind peers, if there are any. All collectors of the app write to the same database. There is no command yet that reads it on another machine. It is built on the [hello-pear-bare] template:

- Peer-to-Peer deployment with [pear][pear-docs] CLI
- Peer-to-Peer Over-the-Air updates with [`pear-runtime`][pear-runtime] module
- Bare worker process via `PearRuntime.run(...)`
- Cross-platform standalone distributables via [`bare-build`][bare-build]

## Table of Contents

- [Usage](#usage)
  - [Old samples](#old-samples)
  - [Retention](#retention)
  - [Several collectors](#several-collectors)
  - [Try it locally](#try-it-locally)
  - [Use it as a module](#use-it-as-a-module)
- [Related Repositories](#related-repositories)
- [OS Support](#os-support)
- [Requirements](#requirements)
- [Development](#development)
  - [Install Dependencies](#install-dependencies)
  - [Create an upgrade link](#create-an-upgrade-link)
  - [Start](#start)
  - [Release](#release)
    - [Prerelease](#prerelease)
    - [Stable release](#stable-release)
- [Architecture](#architecture)
  - [Updates](#updates)
  - [Workers](#workers)
- [Peer-to-Peer Deployments](#peer-to-peer-deployments)
- [Installing Distributables](#installing-distributables)
- [Scripts](#scripts)
  - [Signing Standalones](#signing-standalones)
- [Project Structure](#project-structure)
- [Troubleshooting](#troubleshooting)

## Usage

Create the keys for a new app once. This makes the shared database, saves the keys in `collector.json` in the storage directory and prints two tokens:

```sh
npm start -- --storage ./collector --init --blind-peer <blind peer key>
```

| Token      | Goes to    | Gives                                                            |
| ---------- | ---------- | ---------------------------------------------------------------- |
| App token  | The app    | What an install needs to send its samples                        |
| Read token | Dashboards | Read access to the totals. It cannot be taken back from a holder |

`--blind-peer` can be given more than once. It can also be left out:

```sh
npm start -- --storage ./collector --init
```

The collector announces itself on a DHT topic that is made from the app token. An install that connects to it there gives it its log directly. [pear-metrics] connects to three collectors at most. With blind peers in the app token, installs also put their logs on the blind peers, and the collector reads from them what it missed while it was offline, after an outage of one hour or less (see [Old samples](#old-samples)).

The app token sets one of two scenarios. Without `--public` it is sealed. Add `--public` to `--init` for the public scenario:

```sh
npm start -- --storage ./collector --init --public --blind-peer <blind peer key>
```

|                                            | Sealed (default)                    | Public                              |
| ------------------------------------------ | ----------------------------------- | ----------------------------------- |
| Samples in an install log                  | Sealed to the collector key         | Plain                               |
| Who can read the samples                   | The collector                       | Everyone with the app token         |
| Who gets the list of logs from a collector | Collectors with the same secret key | Everyone with the app token         |
| Who writes the totals                      | Collectors with the same secret key | Collectors with the same secret key |

`--init` and `--tokens` print the scenario. The app token is in each copy of the app, so a change of scenario needs new keys and a new release of the app. A second `--init` in the same storage directory is refused.

In the public scenario, the app must tell its users that everyone with the app token can read their samples, and count totals from the samples of all installs. The shared database is encrypted in the two scenarios.

The read token has the key of the shared database, the key that decrypts it, and the blind peers. An app has one read token, and `collector.json` holds it. The collector puts the shared database on these blind peers, so a holder of the read token can get the totals from them while the collector is offline. The blind peers cannot read it. The collector also announces itself on a DHT topic that is made from the key of the shared database. A holder of the read token that connects to it there gets the totals from the collector. With no blind peer, the read token lists none, and a holder gets new totals only while a collector is online. A holder of the read token cannot write to the database. No command takes a read token yet.

To print both tokens again, run:

```sh
npm start -- --storage ./collector --tokens
```

Start the collector:

```sh
npm start -- --storage ./collector
```

It prints one line per install and per sample:

```
accepted <log key>
sample <log key>
```

If a sample does not count in the totals, a line with the reason follows it, such as `skipped <log key>: no valid start`. An install with an older version of pear-metrics is the usual cause.

In a terminal, you can type commands while it runs:

```
> ls inst/
<log key>/
> cat inst/<log key>/latest
```

`ls` lists what is under a path and `cat` shows one row. `rm` removes one row, and `rm -r` every row under a path. `help` lists the commands. The commands show two databases as one: the totals under `agg/`, which are in the shared database, and the rows per install, which stay on this machine. The shared database also has one row under `writer/` for each collector that was added as a writer. `rm` does not block an install: it is saved again with its next sample. `rm` of a total removes it until its 5 minutes get a new sample. Then the collector counts them again and the total is back.

The collector counts totals per 5 minutes, in UTC:

```
> ls agg/1.0.0/darwin/worker/
2026-12-02T10:00
> cat agg/1.0.0/darwin/worker/2026-12-02T10:00
{
  "installs": 2,
  "samples": 9,
  "dht": {
    "game": {
      "installs": 2,
      "firewalled": 1,
      "requests": { "responses": 118, "timeouts": 3 }
    }
  }
}
```

The path is `agg/<version>/<platform>/<process>/<start of the 5 minutes>`. `samples` is the number of samples that the total counts, and `installs` the number of installs that sent them. Each metric has a type (see `lib/metrics.js`):

| Type      | Example                        | Total                              |
| --------- | ------------------------------ | ---------------------------------- |
| `counter` | connections, punches, requests | how often it happened in 5 minutes |
| `flag`    | firewalled                     | installs that last said yes        |
| `state`   | NAT type                       | installs that last had each value  |
| `gauge`   | event loop lag                 | p50 and p99 over the installs      |

A sample has the p50 and p99 of its event loop lag. For each install, the collector takes the median of its p50 values and its largest p99. So `loopLag.p99.p50` is the p50 over the installs of the largest p99. With fewer than 100 installs, the p99 over the installs is the largest value.

An install counts once. Do not add up installs over several paths: an install can be in more than one, such as after an update.

The totals come from three kinds of rows:

1. `samples/<start>/<group>/<log key>/<entry>`: what one sample adds. Counters in a sample are running totals, so this is the difference to the install's sample before it. After an app restart, counters begin at 0 again. A group is `<version>/<platform>/<process>`.
2. `dirty/<start>/<group>`: a mark that this total has new rows. It is written together with the row, so it survives a restart.
3. `agg/<group>/<start>`: the total, in the shared database. Once a minute, the collector takes the marked totals whose 5 minutes are over. It adds up all rows of each one again, writes them in one entry (250 totals at most, then the next entry), then removes the marks.

The collector writes a total after its 5 minutes are over, at the first count that is at least one minute after their end. So a reader, such as a dashboard, gets no row while the 5 minutes run. It gets the row 1 to 2 minutes after their end. The 5 minutes of a sample come from the clock of the install. A late sample marks its total again, and the next count writes it again.

In the terminal, `cat agg/<group>/<start>` also shows a total that is not written yet. The collector counts it from the sample rows at that moment. `ls` lists only the totals that are written.

In the shared database, a row is `{ "count": <samples>, "value": <total> }`. The collector writes a total only if it counts more samples than the row that is there. The database keeps the row with the higher count. With an equal count, it keeps the row with the greater bytes, so the result does not depend on the order. `cat` shows the value.

A row depends only on the install's log, so a sample that is read twice makes the same row again. If a sample is bad, the next one makes up for it. A late sample corrects the total. Samples more than 24 hours late are not counted, so older rows are removed. This does not free disk space, because the database only grows.

### Old samples

A collector does not read the samples that a log had before the collector saw it. From a new log it downloads two entries: the first one, which is the join entry, and the newest one. The newest sample is the start value of the counters. The collector saves it as `inst/<log key>/latest` and does not count it, so it prints `accepted` and no `sample` line. It counts from the next sample. For a counter, that is the difference to the start value. A log with no sample has no start value, and its first sample counts with its full counters. The same applies when the newest entry is not a valid sample: the next sample counts with its full counters.

This is the same for a log from an install, from a blind peer and from another collector. The totals of a new collector start with the 5 minutes of its start. The totals of the time before are in the shared database, if a collector was online at that time. Samples that no collector read at their time are in no total.

`cat inst/<log key>/latest` shows a start value like each other sample. The row does not say that the sample was not counted.

Once a minute, at the count, the collector saves the time in the row `counted`. At its next start, it compares that time with the clock:

| Time since the last count            | What the collector does with each saved log                              |
| ------------------------------------ | ------------------------------------------------------------------------ |
| One hour or less                     | It reads and counts each entry that it missed                            |
| More than one hour, or no saved time | It downloads the newest entry as the start value, and no entry before it |

`--max-outage <minutes>` sets this limit. With `--max-outage 0`, the collector reads the entries that it missed after an outage up to the retention (see [Retention](#retention)). With a limit above 0, the 5 minutes of a longer outage have no totals from this collector. A collector that was online at that time has them.

### Retention

The collector and the install keep each entry of an install log for 7 days, and then drop it from their disk. The totals in the shared database stay. The collector drops only entries that it read, and it keeps the first entry and the newest entry that it read. A collector that gets the log later reads these two. The install keeps its first and its newest entry.

A log holds no time for each entry. So once a day, at the count, the collector saves the time and the entry that it read last in the local data of the log, and it drops the entries before the entry of a time that is more than 7 days ago. An entry goes when it is 7 to 8 days old.

`--retention <days>` sets the time. The install has its own setting, with the same default (see [pear-metrics](https://github.com/probe-lab/pear-metrics)). After an outage of more than the retention, the collector does not read the entries that it missed, also with `--max-outage 0`, because the install can have dropped them.

The disk space comes back when the storage compacts its files, which can take some days. A blind peer does not drop old entries. When it holds more than its limit (100 GB by default), it removes all entries of the logs that changed least recently, and keeps the entries that come after.

So the next entry that the collector waits for can be gone. Once a minute, it checks the peers of the log that are connected. If each of them says that it does not have the entry, the collector goes on at the newest entry, as with a new log: the newest sample is the start value and does not count. The collector keeps waiting while no peer of the log is connected, and while a peer has the entry or did not answer yet, so an install that is offline or a slow peer does not make it skip samples. A blind peer that removed the entries of a log cannot prove the length of the log to a collector that did not have that length before. That collector waits until the install or a different collector connects. A new collector that finds a log without its first entry does not reject it. It tries again when a peer names the log again.

### Several collectors

More than one collector can run for one app. An install connects to three collectors at most, so a collector does not get each install directly. The collectors find each other on the topic of the app. Each collector tells the others which install logs it accepted. A collector that gets a new log this way copies its first and its newest entry, and then each new entry. A collector that starts later also gets the installs that stopped before it started, if one other collector is online. It does not count their old samples (see [Old samples](#old-samples)).

A second collector needs a copy of `collector.json` from the first one, and its own storage directory:

```sh
mkdir ./collector-2
cp ./collector/collector.json ./collector-2/
npm start -- --storage ./collector-2
```

Copy only this file, not the rest of the storage directory, and do not run `--init` again: that makes keys for a new app. The file holds the collector secret key, so keep it private. In the sealed scenario, a collector gives its list of logs only to collectors with this key.

All collectors write to one totals database, and a dashboard reads it with the one read token of the app. `--init` makes the database in the storage directory of the first collector. The read token in `collector.json` tells a second collector which database to open, and `--tokens` prints the same two tokens in each storage directory.

A new collector cannot write to the database at once. It names its log to the other collectors, and a collector that can write adds it as a writer. Only a collector with the collector secret key can ask for this, in the two scenarios. So a new collector needs one collector that can write online at its first start. Until it is added, it reads samples and keeps them, and it writes their totals after that. It asks again each minute. When it is a writer, it needs no other collector to start or to write.

Two collectors can count different totals for the same 5 minutes, because one of them has more install logs at that time. The database keeps the total with the higher sample count, so all collectors and all dashboards see the same rows.

### Try it locally

`npm run dev:network` starts a test network and a blind peer on this machine and prints the commands to run next. `npm run dev:install -- <app token> <bootstrap>` starts a fake install that sends a sample every 5 seconds. Add `--public` to the `--init` command to try the public scenario.

To try a collector with no blind peer, run `npm run dev:network -- --no-blind-peer`. It starts the test network only. The fake install then needs `--direct` at the end of its command: it looks up the topic and connects to the collectors that it finds. With a blind peer, `--direct` makes it send on the two paths. To try several collectors, copy `collector.json` to a second storage directory and start a collector there with the same `--bootstrap`, while the first collector runs.

An app that sends over the public DHT, such as `snake`, cannot reach a local test network. For it, run `npm run dev:network -- --public`: this starts only the blind peer, on the public DHT. Leave out the bootstrap nodes in the other commands.

### Use it as a module

The package exports one class, `Collector`. [pear-dashboard] uses it.

```js
const Collector = require('pear-metrics-collector')

// One more collector of the app, with the three fields of collector.json
const collector = new Collector(store, { swarm, token, collectorSecretKey, readToken })

// Reads the totals only: needs the read token and nothing else
const reader = new Collector(store, { swarm, readToken, readOnly: true })

await collector.ready()
```

`store` is a Corestore that the caller does not replicate with other peers, and `swarm` is a Hyperswarm. The two stay open when the collector closes.

| Member                                                 | Read-only           | Collects |
| ------------------------------------------------------ | ------------------- | -------- |
| `bee`: the totals, as a Hyperbee                       | Yes                 | Yes      |
| `connected`, and the events `connect` and `disconnect` | Yes                 | Yes      |
| The event `update`: the totals changed                 | Yes                 | Yes      |
| `writable`: it can write totals                        | Always `false`      | Yes      |
| `installs`: the rows per install, as a Hyperbee        | `null`              | Yes      |
| `install(key)`, `samples(key, opts)`                   | The promise rejects | Yes      |
| `remove(keys)`, `total(key)`, `summarize()`            | The promise rejects | Yes      |
| The events `accept`, `reject`, `sample` and `skip`     | No                  | Yes      |

A read-only collector joins no topic and announces nothing. It connects to the blind peers of the read token and to the collectors that are online, and it keeps its own copy of the totals. To change the mode, close the collector and make a new one.

`samples(key, { from, to, wait })` gives the samples of one install in a time range, oldest first, read from its log. The collector has the entries that it read since it saw the log for the first time. With `wait`, a time in ms, it also asks the connected peers for the entries that it does not have. `key` is the log key of the install, as a buffer or as the text in the rows `inst/<log key>/`.

## Related Repositories

Pear has official templates for desktop, terminal, short-lived CLI, and mobile apps. See [Start from a template][from-a-template] to compare them and pick the one that matches what you're shipping.

## OS Support

- **macOS** — arm64, x64
- **Linux** — arm64, x64
- **Windows** — arm64, x64

## Requirements

- `npm` via [Node.js][nodejs]
- [pear][pear-docs] - `npx pear`

## Development

### Install Dependencies

```sh
npm install
```

### Create an upgrade link

This template expects `package.json` to contain a valid `pear://` link in the `upgrade` field. If it still contains the placeholder `pear://<YOUR_KEY_HERE>`, startup will fail with `INVALID_URL`.

Create a link with [`pear touch`](https://docs.pears.com/reference/cli.html#pear-touch-flags-channel):

```sh
pear touch
```

Copy the generated `pear://...` link into the `upgrade` field in `package.json`.

### Start

Start app in development mode:

```sh
npm start
```

By default this repo starts with `--no-updates` in development to avoid local dev binaries being swapped while you iterate.

Enable updates for local flow testing:

```sh
npm start -- --updates
```

### Release

A tag that starts with `v` starts `.github/workflows/publish.yml`. The workflow publishes the package to npm and creates the GitHub release with the tarball attached. npm trusts the workflow, so the repository holds no npm token.

Set up once:

1. On npmjs.com, open `pear-metrics-collector`, Settings, Trusted Publisher. Enter the repository `probe-lab/pear-metrics-collector`, the workflow `publish.yml` and the environment `npm`.
2. Create the environment `npm` in the repository settings on GitHub.

#### Prerelease

While the version has an `-alpha` suffix, the workflow publishes under the `alpha` dist-tag. `latest` does not move.

1. Commit all changes. `npm version` stops when the working tree has changes.
2. Run `npm version prerelease`. It changes `0.1.0-alpha.1` to `0.1.0-alpha.2`, commits, and creates the tag `v0.1.0-alpha.2`.
3. Run `git push && git push --tags`.
4. Check the run in the Actions tab.

The tag is `v` and the version in `package.json`. npm refuses to publish a version twice. If a run fails, run the job again. Do not move the tag.

#### Stable release

After the last prerelease:

1. Remove `tag: alpha` from `.github/workflows/publish.yml` and commit. The workflow then publishes under `latest`.
2. Run `npm version 0.1.0`, or the version that follows the last prerelease.
3. Run `git push && git push --tags`.

Later releases use `npm version patch`, `minor` or `major`. To start a new prerelease line, put `tag: alpha` back first, then run `npm version preminor --preid=alpha`. This keeps `latest` on the last stable version.

## Architecture

### Updates

Updates are managed by the `App` class in `app.js`, which wraps the updater lifecycle as a ready resource and emits update events for `bin.mjs` to log.

The worker uses `pear-runtime` and the configured `upgrade` link in `package.json`.

Per-run disable updates:

```sh
npm start -- --no-updates
```

### Workers

The main CLI starts `workers/main.js` as a Bare sidecar and communicates with it over framed IPC.

Maintainers use `hello-pear-worker` and [`inline-worker`](https://github.com/holepunchto/inline-worker) as development dependencies. After updating the worker package, inline it and save its runtime dependencies in this app:

```sh
npm run inline-worker
```

Commit `workers/main.js`, `package.json`, and `package-lock.json` together. Users receive the committed worker and do not need to run this command. Remove the worker's source URL and version comment before editing it to preserve your changes on later updates.

## Peer-to-Peer Deployments

Use the [`pear`][pear-docs] CLI to deploy applications.

The full release flow — stage, provision, and multisig — plus the Foundational Steps, release lines, and per-OS build/signing details now live in the Pear docs:

- [Deploy your application](https://docs.pears.com/how-to/operate-an-app/manual-deployment/deployment) — the eight Foundational Steps, command by command
- [Release pipeline](https://docs.pears.com/explanation/deployment-releasing-apps-p2p) — why stage, provision, and multisig exist and how they chain together
- [Build desktop distributables](https://docs.pears.com/how-to/operate-an-app/build-and-package/build-desktop-distributables) — macOS, Windows, and Linux signing and notarization

The Foundational Steps bootstrap the deployment and then feed into the repeating release cycle:

```mermaid
graph TD
    subgraph Link Setup
        T(0. Touch & Seed) --> U(1. Set upgrade link)
    end

    U -.-> V

    V(2. Version) --> Make(3. Make Distributables)
    Make --> Build(4. Build Deployment Directory)
    Build --> Stage(5. Stage)
    Stage -->|iterate| V
    Stage -->|stable| Prov(6. Provision)
    Prov -->|assessed| Req(7d. Prepare Request)
    Req --> Sign(7e. Sign)
    Sign --> Verify(7f. Verify)
    Verify --> Commit(7g. Commit)
    Commit --> Live[Production Live]
    Live -->|next release| V

    K(7a. Create Signing Keys) --> C(7b. Create Multisig Config)
    Prov -->|setup| C
    C --> L(7c. Set upgrade to Multisig Link)
    L --> Req
```

## Installing Distributables

Once the `pear://<key>` upgrade link is seeding the build deployment folder the CLI standalone binary can be installed peer-to-peer directly onto the system with Pear:

```sh
npx pear-install pear://<key>
```

## Scripts

- `npm run inline-worker` - update the committed worker and its runtime dependencies (maintainers)
- `npm start` - run the Bare CLI in dev mode (`bare bin.mjs --no-updates`)
- `npm run dev:network` - start a local test network and blind peer
- `npm run dev:install` - start a fake install that sends samples
- `npm test` - run `brittle-bare` tests
- `npm run lint` - run prettier check and lunte
- `npm run format` - format repository with prettier
- `npm run make` - build a standalone for the current host to `out/make`
- `npm run make:darwin-arm64` - build standalone to `out/darwin-arm64`
- `npm run make:darwin-x64` - build standalone to `out/darwin-x64`
- `npm run make:linux-arm64` - build standalone to `out/linux-arm64`
- `npm run make:linux-x64` - build standalone to `out/linux-x64`
- `npm run make:win32-arm64` - build standalone to `out/win32-arm64`
- `npm run make:win32-x64` - build standalone to `out/win32-x64`

Set `HOST` to override the target used by `npm run make`, for example:

```sh
HOST=linux-arm64 npm run make
```

### Signing Standalones

`npm run make` supports the signing credentials provided by the [`make-pear-app` GitHub Action][make-pear-app]:

- On macOS, set `MAC_CODESIGN_IDENTITY` to sign with the hardened runtime. Set `KEYCHAIN_PROFILE` as well to submit the signed executable to Apple's notary service.
- On Windows, set `WINDOWS_CERT_SHA1` to sign with the matching certificate from the current user's certificate store.

The platform-specific `make:<platform>-<arch>` scripts build unsigned standalones.

## Project Structure

- `bin.mjs` - CLI entrypoint and runtime wiring
- `app.js` - update resource used by the entrypoint
- `workers/main.js` - Bare worker: updates and the collector
- `index.js` - the class that the package exports: a collector, or with `readOnly` a reader of the totals
- `lib/collector.js` - finds installs, reads their samples and writes totals
- `lib/shared.js` - the shared database with the totals
- `lib/reader.js` - reads the shared database of a collector with its read token
- `lib/keys.js` - creates, saves and loads the collector's keys
- `scripts/dev-*.js` - local test network and fake install
- `scripts/make.js` - standalone builder with host selection, signing, and notarization support
- `test/index.js` - brittle-bare tests

## Troubleshooting

- `INVALID_URL: Invalid URL 'pear://<YOUR_KEY_HERE>'` means the placeholder `upgrade` link in `package.json` has not been replaced. Run `pear touch`, then put the generated `pear://...` link in `package.json`.
- If updates do not trigger, verify `package.json` contains a valid `upgrade` Pear link and that peers are seeding the target drive.
- If `npm run make` fails on unsupported hosts, run a specific `make:<platform>-<arch>` script or build on a supported host.
- This template does not implement app-level data persistence; it is a minimal CLI + updater example.

<!-- Reference Links -->

[pear-docs]: https://docs.pears.com
[from-a-template]: https://docs.pears.com/p2p/getting-started/from-a-template/
[hello-pear-bare]: https://github.com/holepunchto/hello-pear-bare
[pear-metrics]: https://github.com/probe-lab/pear-metrics
[pear-dashboard]: https://github.com/probe-lab/pear-dashboard
[hello-pear-daemon]: https://github.com/holepunchto/hello-pear-daemon
[hello-pear-worker]: https://github.com/holepunchto/hello-pear-worker
[pear-runtime]: https://github.com/holepunchto/pear-runtime
[Bare]: https://github.com/holepunchto/bare
[nodejs]: https://nodejs.org
[bare-build]: https://github.com/holepunchto/bare-build
[make-pear-app]: https://github.com/holepunchto/actions/tree/main/make-pear-app
