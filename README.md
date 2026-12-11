# pear-metrics-collector

> Collects opt-in metrics from Pear app installs

A terminal app on [Bare] for the developer of a Pear app. Installs of the app send their metrics with [pear-metrics]. The collector reads these metrics, counts totals per 5 minutes, per hour and per day, and writes the totals to a shared, encrypted database. Dashboards, such as [pear-dashboard], read the totals from that database.

This package is in early development.

The package exports one class, `Collector`, with two modes:

| Mode              | Who uses it                                  | Needs                                                          | What it does                                                                      |
| ----------------- | -------------------------------------------- | -------------------------------------------------------------- | --------------------------------------------------------------------------------- |
| Collect (default) | The terminal app, and each collector process | The metrics token, the collector secret key and the read token | Finds the installs, reads their samples and writes the totals                     |
| Read-only         | Dashboards                                   | The read token                                                 | Reads the totals from the blind peers and from the collectors. It writes nothing. |

The terminal app always runs in the collect mode. A dashboard uses the read-only mode through the module (see [Use it as a module](#use-it-as-a-module)).

The metrics token also sets one of two scenarios. In the sealed scenario, which is the default, only the collectors can read the samples. In the public scenario, each holder of the metrics token can read them (see [Choose a scenario](#choose-a-scenario)).

It is built on the [hello-pear-bare] template:

- Peer-to-Peer deployment with [pear][pear-docs] CLI
- Peer-to-Peer Over-the-Air updates with [`pear-runtime`][pear-runtime] module
- Bare worker process via `PearRuntime.run(...)`
- Cross-platform standalone distributables via [`bare-build`][bare-build]

## Table of Contents

- [How it works](#how-it-works)
- [Setup](#setup)
  - [Create the keys](#create-the-keys)
  - [Choose a scenario](#choose-a-scenario)
  - [Storage directory](#storage-directory)
  - [Add a collector](#add-a-collector)
- [Usage](#usage)
  - [Start the collector](#start-the-collector)
  - [Commands and options](#commands-and-options)
  - [Run it on a server](#run-it-on-a-server)
  - [Terminal commands](#terminal-commands)
  - [Read the totals](#read-the-totals)
  - [Try it locally](#try-it-locally)
  - [Use it as a module](#use-it-as-a-module)
- [Behavior](#behavior)
  - [What is written when](#what-is-written-when)
  - [Scenarios](#scenarios)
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
    - [Release to the stage link](#release-to-the-stage-link)
- [Architecture](#architecture)
  - [Updates](#updates)
  - [Workers](#workers)
- [Peer-to-Peer Deployments](#peer-to-peer-deployments)
  - [Release links](#release-links)
- [Installing Distributables](#installing-distributables)
- [Scripts](#scripts)
  - [Signing Standalones](#signing-standalones)
- [Project Structure](#project-structure)
- [Troubleshooting](#troubleshooting)

## How it works

```mermaid
graph LR
    I[Installs] -->|install logs| B[Blind peers]
    I -->|install logs| C[Collectors]
    B -->|install logs| C
    C -->|totals| D[Dashboards]
    C -->|totals| B
    B -->|totals| D
```

Each install writes its samples to a log, the install log, and gives the log to the collectors of the app. The collector announces itself on a DHT topic that is made from the metrics token, so installs can connect to it. If the metrics token has blind peers, the installs also put their logs on the blind peers. The collector then reads from the blind peers the samples that it missed while it was offline.

The collector checks that each log starts with a join entry, and reads each new sample. It keeps the rows about each install in a local database that stays on its machine. One time each minute, it counts the totals and writes them to the shared database.

All collectors of the app write to the same shared database. The collectors find each other on the topic of the app, and copy the install logs that they miss. The collector also puts the shared database on the blind peers. Thus a dashboard with the read token can read the totals while no collector is online.

[docs/glossary.md](docs/glossary.md) defines the terms of pear-metrics, the collector, Pear Dashboard and hyperant.

## Setup

The examples run `pear-metrics-collector`, the standalone executable from `npm run make` or from [Installing Distributables](#installing-distributables). In a clone of this repository, run `bare bin.mjs` in its place (see [Start](#start)).

### Create the keys

Create the keys for a new app one time. Run `init` in the project folder of the app, the folder with its `package.json` and `pear.json`:

```sh
pear-metrics-collector init --blind-peer <blind peer key>
```

`init` makes the shared database and saves the keys in `collector.json` in the storage directory. It writes the metrics token to `metrics.token` in `pear.json`, and prints two tokens:

| Token         | Goes to                 | Gives                                                             |
| ------------- | ----------------------- | ----------------------------------------------------------------- |
| Metrics token | The app, in `pear.json` | What an install needs to send its samples                         |
| Read token    | Dashboards              | Read access to the totals. You cannot take it back from a holder. |

The app reads the metrics token from `pear.json` and gives it to [pear-metrics]. Only the metrics token goes into `pear.json`: the file is in the staged drive of the app, so each peer of the app can read it. The read token and the collector secret key stay in `collector.json`.

`init` keeps the other fields of `pear.json`, and makes the file if there is none. To write to a different file, give `--config <path>`. `init` refuses a `pear.json` that has a metrics token, and a storage directory that has keys.

You can give `--blind-peer` more than one time. You can also leave it out:

```sh
pear-metrics-collector init
```

Without a blind peer, installs give their logs only to the collectors that are online. A dashboard then gets new totals only while a collector is online.

To print the two tokens again, run:

```sh
pear-metrics-collector tokens
```

`collector.json` holds the collector secret key. Keep the file private. Only the owner of the file can read it.

### Choose a scenario

The metrics token sets one of two scenarios. Without `--public`, the scenario is sealed. To make a public metrics token, add `--public` to `init`:

```sh
pear-metrics-collector init --public --blind-peer <blind peer key>
```

|                                            | Sealed (default)                    | Public                              |
| ------------------------------------------ | ----------------------------------- | ----------------------------------- |
| Samples in an install log                  | Sealed to the collector key         | Plain                               |
| Who can read the samples                   | The collectors                      | Each holder of the metrics token    |
| Who gets the list of logs from a collector | Collectors with the same secret key | Each holder of the metrics token    |
| Who writes the totals                      | Collectors with the same secret key | Collectors with the same secret key |

`init` and `tokens` print the scenario. The shared database is encrypted in the two scenarios.

Each copy of the app has the metrics token. To change the scenario, you must make new keys and release a new version of the app. For new keys, remove `metrics.token` from `pear.json` and give `init` a new storage directory.

In the public scenario, the app must tell its users that each holder of the metrics token can read their samples. Such a holder can also count totals from them.

### Storage directory

`--storage` sets the storage directory. The default is `~/.pear/metrics/<name>`, with the `name` from the `package.json` in the current folder. Thus each app has its own directory when you run the commands in its project folder. In a folder with no `package.json`, or a `package.json` with no `name`, give `--storage`.

The storage directory holds:

| Path                     | What it holds                                                            |
| ------------------------ | ------------------------------------------------------------------------ |
| `collector.json`         | The metrics token, the collector secret key and the read token           |
| `app-storage/`           | The install logs, the local database and the copy of the shared database |
| `pear-runtime/corestore` | The data of the updater                                                  |

The local database is in the RocksDB of the store in `app-storage/`, next to the install logs. It is not a Hyperbee. RocksDB removes a deleted row from the disk at a compaction.

### Add a collector

You can run more than one collector for one app. An install connects to three collectors at most, so a collector does not get each install directly. The collectors copy the logs from each other.

1. Make a storage directory for the new collector:

   ```sh
   mkdir ./collector-2
   ```

2. Copy `collector.json` from the first collector:

   ```sh
   cp ~/.pear/metrics/<name>/collector.json ./collector-2/
   ```

3. Start the new collector:

   ```sh
   pear-metrics-collector collect --storage ./collector-2
   ```

Copy only `collector.json`, not the other data of the storage directory. Do not run `init` again, because that makes keys for a new app.

A new collector cannot write to the shared database at once. A collector that can write must be online and add it as a writer. Until then, the new collector reads samples and keeps them, and it writes their totals later. [docs/collectors.md](docs/collectors.md) explains how the collectors work together.

## Usage

### Start the collector

In the project folder of the app, run:

```sh
pear-metrics-collector collect
```

It prints one line for each event:

| Line                          | Meaning                                                                         |
| ----------------------------- | ------------------------------------------------------------------------------- |
| `accepted <log key>`          | The log starts with a join entry. The collector reads its samples.              |
| `rejected <log key>`          | The first entry of the log is not a join entry. The collector does not read it. |
| `sample <log key>`            | The collector read a new sample from the log.                                   |
| `skipped <log key>: <reason>` | The sample before this line does not count in the totals.                       |

[docs/totals.md](docs/totals.md#samples-that-do-not-count) lists the reasons. An install with an earlier version of pear-metrics is the usual cause.

To stop the collector, push Ctrl+C.

### Commands and options

| Command   | What it does                                                                                       |
| --------- | -------------------------------------------------------------------------------------------------- |
| `init`    | Makes the keys for a new app, writes the metrics token to `pear.json`, prints the tokens and stops |
| `tokens`  | Prints the tokens again and stops                                                                  |
| `collect` | Runs the collector                                                                                 |

Without a command, `pear-metrics-collector` prints the help.

| Option                   | Command   | Default                  | What it does                                                                     |
| ------------------------ | --------- | ------------------------ | -------------------------------------------------------------------------------- |
| `--storage <dir>`        | All       | `~/.pear/metrics/<name>` | Sets the storage directory. See [Storage directory](#storage-directory)          |
| `--config <path>`        | `init`    | `./pear.json`            | Sets the file to write the metrics token to                                      |
| `--public`               | `init`    |                          | Makes a public metrics token                                                     |
| `--blind-peer <key>`     | `init`    | No blind peer            | Adds a blind peer to the tokens. You can give it more than one time.             |
| `--bootstrap <nodes>`    | `collect` | The public DHT           | Sets the DHT bootstrap nodes, as `host:port,host:port`, for a test network       |
| `--port <port>`          | `collect` | A random port            | Sets the UDP port of the DHT node. See [Run it on a server](#run-it-on-a-server) |
| `--max-outage <minutes>` | `collect` | 60                       | After an outage up to this time, the collector reads the samples that it missed  |
| `--retention <days>`     | `collect` | 7                        | Sets the time to keep each entry of an install log                               |
| `--no-updates`           | `collect` | `npm start` gives it     | Disables the OTA updates for this run                                            |

[docs/install-logs.md](docs/install-logs.md) explains `--max-outage` and `--retention`.

### Run it on a server

On a server with a public IP address, installs can connect to the collector directly. Behind a firewall or a NAT, each connection needs a hole punch. A hole punch takes longer, and it fails when the install and the collector are both behind a NAT that changes the port for each connection. An install that cannot connect still sends its samples through the blind peers.

Without `--port`, the DHT node of the collector takes a random UDP port at each start. Give the collector a fixed port, and open that port for incoming UDP in the firewall of the server. A server has no project folder of the app, so also give `--storage` with a copy of `collector.json` (see [Add a collector](#add-a-collector)):

```sh
pear-metrics-collector collect --storage ./collector --port 49737
```

If the port is not free, the collector prints an error and stops.

After the start, the collector prints one of these lines:

| Line                                                                       | Meaning                                                |
| -------------------------------------------------------------------------- | ------------------------------------------------------ |
| `DHT node <host>:<port>: public, peers connect directly`                   | Other DHT nodes reached the collector on this address. |
| `DHT node on UDP port <port>: firewalled, peers connect with a hole punch` | No DHT node reached the port from outside.             |

The first check is at the start. The DHT node checks again after about 20 minutes and when its address changes. The collector prints the line again when the result is different.

If a NAT or a container forwards the port, use the same port number on the two sides. The DHT node stays firewalled when the port that other nodes see is not the port that it listens on.

A public DHT node also becomes a permanent node of the DHT after about 20 minutes. It then answers requests from other nodes of the network.

### Terminal commands

In a terminal, you can type commands while the collector runs:

```
> ls inst/
<log key>/
> cat inst/<log key>/latest
```

| Command        | What it does                  |
| -------------- | ----------------------------- |
| `ls [path]`    | Lists what is under a path    |
| `cat <path>`   | Shows one row                 |
| `rm <path>`    | Removes one row               |
| `rm -r <path>` | Removes each row under a path |
| `help`         | Lists the commands            |

The commands show two databases as one. The totals under `agg/` are in the shared database. The rows about each install are in the local database, which stays on this machine. The shared database also has one row under `writer/` for each collector that a writer added.

`rm` does not block an install. The collector saves the install again with its next sample. `rm` of a total removes it until its period gets a new sample. Then the collector counts the total again.

### Read the totals

The collector counts totals per period, in UTC: per 5 minutes (`5m`), per hour (`1h`) and per day (`1d`). The name of a period is its start time:

```
> ls agg/1.0.0/darwin/worker/
1d/
1h/
5m/
> ls agg/1.0.0/darwin/worker/5m/
2026-12-02T10:00
> cat agg/1.0.0/darwin/worker/5m/2026-12-02T10:00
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

The path is `agg/<version>/<platform>/<process>/<length>/<period>`. The collector writes a total 1 to 2 minutes after the end of its period. The total of an hour or a day is counted from the samples, like the total of 5 minutes: it is not the sum of the shorter totals. Thus `installs` in the total of a day counts each install one time. `samples` is the number of samples in the total, and `installs` is the number of installs that sent them.

Each metric has a type (see `lib/metrics.js`):

| Type      | Example                        | Total                                           |
| --------- | ------------------------------ | ----------------------------------------------- |
| `counter` | connections, punches, requests | How often it occurred in the period             |
| `flag`    | firewalled                     | The number of installs that last said yes       |
| `state`   | NAT type                       | The number of installs that last had each value |
| `gauge`   | event loop lag                 | The p50 and the p99 over the installs           |

A sample has the p50 and the p99 of its event loop lag. For each install, the collector takes the median of its p50 values and its largest p99 value. Thus `loopLag.p99.p50` is the p50 over the installs of the largest p99. With fewer than 100 installs, the p99 over the installs is the largest value.

An install counts one time in a total. Do not add up the installs of more than one path. One install can be in more than one path, for example after an update.

`cat agg/<group>/<length>/<period>` also shows a total that the collector did not write yet. The collector counts it from the sample rows at that time. `ls` lists only the totals that the collector wrote.

### Try it locally

`npm run dev:network` starts a test network and a blind peer on this machine. It prints the commands to run next. `npm run dev:install -- <metrics token> <bootstrap>` starts a fake install that sends a sample each 5 seconds. To try the public scenario, add `--public` to the `init` command.

To try a collector without a blind peer, run `npm run dev:network -- --no-blind-peer`. This starts only the test network. Then add `--direct` at the end of the command for the fake install. With `--direct`, the fake install looks up the topic and connects to the collectors that it finds. With a blind peer, `--direct` makes the fake install send on the two paths.

To try more than one collector, do the steps in [Add a collector](#add-a-collector) while the first collector runs. Give the same `--bootstrap` to each collector.

An app that sends over the public DHT, such as `snake`, cannot reach a local test network. For such an app, run `npm run dev:network -- --public`. This starts only the blind peer, on the public DHT. Do not give bootstrap nodes in the other commands.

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

| Option               | Mode      | Default                  | What it sets                                                             |
| -------------------- | --------- | ------------------------ | ------------------------------------------------------------------------ |
| `swarm`              | Both      |                          | The Hyperswarm                                                           |
| `readToken`          | Both      |                          | The read token                                                           |
| `readOnly`           | Both      | `false`                  | `true` selects the read-only mode                                        |
| `token`              | Collect   |                          | The metrics token                                                        |
| `collectorSecretKey` | Collect   |                          | The collector secret key, as a buffer                                    |
| `interval`           | Collect   | 60,000 ms                | The time between two counts                                              |
| `maxOutage`          | Collect   | 3,600,000 ms             | The same as `--max-outage`, in ms                                        |
| `retention`          | Collect   | 7 days, in ms            | The same as `--retention`, in ms                                         |
| `recheck`            | Collect   | 60,000 ms                | The time between two checks for an entry that is gone                    |
| `backoff`            | Read-only | 1, 2, 5, 15, 30 and 60 s | The times before each next try to connect, in ms. The last time repeats. |

| Member                                                       | Read-only           | Collect |
| ------------------------------------------------------------ | ------------------- | ------- |
| `bee`: the totals, as a Hyperbee                             | Yes                 | Yes     |
| `connected`, and the events `connect` and `disconnect`       | Yes                 | Yes     |
| The event `update`: the totals changed                       | Yes                 | Yes     |
| `writable`: it can write totals                              | Always `false`      | Yes     |
| `installs`: the local database, read-only                    | `null`              | Yes     |
| `install(key)`, `samples(key, opts)`                         | The promise rejects | Yes     |
| `remove(keys)`, `total(key)`, `pending(opts)`, `summarize()` | The promise rejects | Yes     |
| The events `accept`, `reject`, `sample` and `skip`           | No                  | Yes     |

A read-only collector joins no topic and announces nothing. It connects to the blind peers of the read token and to the collectors that are online. It keeps its own copy of the totals. To change the mode, close the collector and make a new one.

`samples(key, { from, to, wait })` gives the samples of one install in a time range, oldest first, from its log. The collector has the entries that it read since it first saw the log. With `wait`, a time in ms, it also asks the connected peers for the entries that it does not have. `key` is the log key of the install, as a buffer or as the text in the rows `inst/<log key>/`.

`pending()` gives each total that waits for the count step, as `{ key, value }`, counted from the sample rows. `key` is the key of the row in the shared database. A collector that is not a writer yet keeps these totals until a writer adds it, so a dashboard can show them before then. They have only the samples that this collector read. `pending({ running })` lists only the periods that run of the lengths in `running`, such as `['5m', '1h']`. The total of the day that runs is the slowest to count: it reads all sample rows of the day.

`Collector.readToken(store, token)` makes the shared database of a new app in the store of its first collector, and returns the read token. `init` uses it.

## Behavior

### What is written when

The collector writes to three places: the local database, the shared database and the install logs on its disk.

| Data                                         | Where                 | Written                                                           | Removed                                                                                   |
| -------------------------------------------- | --------------------- | ----------------------------------------------------------------- | ----------------------------------------------------------------------------------------- |
| `collector.json`                             | The storage directory | At `init`                                                         | Never                                                                                     |
| `inst/<log key>/info`                        | The local database    | When the collector accepts a log                                  | With `rm`                                                                                 |
| `inst/<log key>/latest`                      | The local database    | For each sample that the collector reads                          | With `rm`                                                                                 |
| `samples/<period>/<group>/<log key>/<entry>` | The local database    | For each sample that counts                                       | At the count, 1 day after the end of its day                                              |
| `dirty/<length>/<period>/<group>`            | The local database    | With each sample row, one for each period that it counts in       | At the first count after the period is over, or after its grace time for a late sample    |
| `counted`                                    | The local database    | At each count, one time each minute                               | Never                                                                                     |
| `agg/<group>/<length>/<period>`              | The shared database   | At the first count that is 1 minute or more after the period ends | With `rm`                                                                                 |
| `writer/<key>`                               | The shared database   | When a writer adds a collector                                    | Never                                                                                     |
| Entries of install logs                      | `app-storage/`        | When the collector reads them                                     | After the retention, but not the first entry and the newest entry that the collector read |

A group is `<version>/<platform>/<process>`, and a length is `5m`, `1h` or `1d`. For example, a sample from 10:03 UTC is in the period `5m/2026-12-02T10:00`. The period ends at 10:05. The collector writes the total at its first count at or after 10:06, thus between 10:06 and 10:07. The sample is also in `1h/2026-12-02T10:00`, written between 11:01 and 11:02, and in `1d/2026-12-02T00:00`, written between 00:01 and 00:02 the next day.

[docs/totals.md](docs/totals.md) explains each row and when it changes.

### Scenarios

| Scenario                                                             | What the collector does                                                                              | Details                                                               |
| -------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------- |
| It finds a new log                                                   | Reads the join entry and the newest entry. The newest sample is the start value and does not count.  | [Old samples](docs/install-logs.md#old-samples)                       |
| The first entry of a log is not a join entry                         | Rejects the log                                                                                      | [New logs](docs/install-logs.md#new-logs)                             |
| pear-metrics starts its counters again, such as after an app restart | Counts the counters of the next sample from 0                                                        | [From a sample to a row](docs/totals.md#from-a-sample-to-a-row)       |
| A sample is late, within the grace time of its period                | Counts the total one more time after the grace time: 1 hour for 5 minutes and hours, 1 day for days  | [Late samples](docs/totals.md#late-samples)                           |
| A sample is late, after the grace time of its period                 | Does not count it in this total. It still counts in the longer periods whose grace time is not over  | [Late samples](docs/totals.md#late-samples)                           |
| The grace time of the day of a sample is over, or it is 5 min early  | Does not count it                                                                                    | [Samples that do not count](docs/totals.md#samples-that-do-not-count) |
| The collector was offline for 1 hour or less                         | Reads and counts each sample that it missed                                                          | [Outages](docs/install-logs.md#outages)                               |
| The collector was offline for more than 1 hour                       | Goes on at the newest entry of each log. The missed periods have no totals from this collector.      | [Outages](docs/install-logs.md#outages)                               |
| No connected peer has the next entry of a log                        | Goes on at the newest entry                                                                          | [Entries that are gone](docs/install-logs.md#entries-that-are-gone)   |
| No peer of a log is connected                                        | Waits                                                                                                | [Entries that are gone](docs/install-logs.md#entries-that-are-gone)   |
| A new collector is not a writer yet                                  | Keeps its sample rows and asks to be added each minute. It writes the totals after a writer adds it. | [Writers](docs/collectors.md#writers)                                 |
| Two collectors count different totals for one period                 | The shared database keeps the total with more samples                                                | [Two totals for one period](docs/totals.md#two-totals-for-one-period) |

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

`npm start` runs `bare bin.mjs collect --no-updates`, to avoid local dev binaries being swapped while you iterate.

To run `init` or `tokens`, run `bare bin.mjs` with the command. In this folder the defaults come from the `package.json` and the `pear.json` of this repository, so give `--storage`, and give `--config` to `init`:

```sh
bare bin.mjs init --storage ~/.pear/metrics/<name> --config <project folder>/pear.json
```

Then start the collector with `npm start -- --storage ~/.pear/metrics/<name>`.

Enable updates for local flow testing:

```sh
npm start -- --updates
```

### Release

A tag that starts with `v` starts `.github/workflows/publish.yml`. The workflow publishes the package to npm and creates the GitHub release with the tarball attached. npm trusts the workflow, so the repository holds no npm token.

Set up one time:

1. On npmjs.com, open `pear-metrics-collector`, Settings, Trusted Publisher. Enter the repository `probe-lab/pear-metrics-collector`, the workflow `publish.yml` and the environment `npm`.
2. Create the environment `npm` in the repository settings on GitHub.

#### Prerelease

While the version has an `-alpha` suffix, the workflow publishes under the `alpha` dist-tag. `latest` does not move.

1. Commit all changes. `npm version` stops when the working tree has changes.
2. Run `npm version prerelease`. It changes `0.1.0-alpha.1` to `0.1.0-alpha.2`, commits, and creates the tag `v0.1.0-alpha.2`.
3. Run `git push && git push --tags`.
4. Check the run in the Actions tab.

The tag is `v` and the version in `package.json`. npm refuses to publish a version two times. If a run fails, run the job again. Do not move the tag.

#### Stable release

After the last prerelease:

1. Remove `tag: alpha` from `.github/workflows/publish.yml` and commit. The workflow then publishes under `latest`.
2. Run `npm version 0.1.0`, or the version that follows the last prerelease.
3. Run `git push && git push --tags`.

Later releases use `npm version patch`, `minor` or `major`. To start a new prerelease line, put `tag: alpha` back first, then run `npm version preminor --preid=alpha`. This keeps `latest` on the last stable version.

#### Release to the stage link

A stage release puts the build of one version on the stage link (see [Release links](#release-links)). Do the npm steps first, so that the version and its tag are on GitHub.

1. Start the build for the six hosts and follow the run until it ends:

   ```sh
   gh workflow run build.yaml --ref main
   gh run watch
   ```

   The last job, `Package by-arch`, makes the deployment folder and uploads it as the artifact `by-arch`. If a job fails with a network timeout, run `gh run rerun <run-id> --failed`.

2. Download the artifact and unpack it:

   ```sh
   gh run download <run-id> -n by-arch -D out/artifact-<version>
   mkdir -p out/deployment-<version>
   tar -xzf out/artifact-<version>/by-arch.tar.gz -C out/deployment-<version>
   ```

   The folder has `package.json` and one program for each host in `by-arch/<host>/app/`.

3. Do a dry run of the stage and read the list of changes:

   ```sh
   pear stage --dry-run pear://5oppg6okmboutya5h1h8tgpzjuhybff55a6ta43ai8odbwirkrqo ./out/deployment-<version>
   ```

4. Run the same command without `--dry-run`. The `Latest:` line of the output shows the versioned link of this build.

5. Seed the stage link until the seed server has a full copy:

   ```sh
   pear seed --until-sync q4wmb67qe63dobyni563fq65draycxag6qzu5rhh5a6bcpcxw5my pear://5oppg6okmboutya5h1h8tgpzjuhybff55a6ta43ai8odbwirkrqo
   ```

   The key is the `Whoami` key of the seed server. `pear seed` shows it on the server.

Run steps 3 to 5 on the machine that made the stage link.

The builds have no signature. `build.yaml` sets `signed: 'false'` until the `release` environment on GitHub has the certificates.

An installed collector does not take a stage build by itself, because its updater reads the production link. To get a stage build, install it again:

```sh
pear install pear://5oppg6okmboutya5h1h8tgpzjuhybff55a6ta43ai8odbwirkrqo
```

`pear provision` accepts only a version without a suffix, such as `0.1.0`. A version with `-alpha` thus stays on the stage link.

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

The worker runs the updater and the collector. It sends one line to the CLI for each event of the collector, and runs the terminal commands that the CLI sends. The collector has its own Corestore in `app-storage/`. With updates on, the swarm replicates the store of the updater with each connection, so the collector does not use that store.

Maintainers use `hello-pear-worker` and [`inline-worker`](https://github.com/holepunchto/inline-worker) as development dependencies. `workers/main.js` started as the inlined worker of `hello-pear-worker`, and now also has the code that starts the collector. It has no source URL and version comment, so `npm run inline-worker` does not replace it. To take a change from `hello-pear-worker`, copy the change into `workers/main.js` by hand.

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

### Release links

| Link       | Value                                                         | Use                                                                                                       |
| ---------- | ------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------- |
| Stage      | `pear://5oppg6okmboutya5h1h8tgpzjuhybff55a6ta43ai8odbwirkrqo` | `pear stage` writes each build to this link first.                                                        |
| Provision  | `pear://sdwsu6o77wsze315zesq7pawk6igtcyy8z8rfimrx1sy8n19gh8o` | `pear provision` copies one staged version to this link. A multisig request names a version of this link. |
| Production | `pear://qcrz18pkny9itbnhpeygx4re3jebckkp4jk8dnbpdhrztfsfd3ho` | The `upgrade` link in `package.json`. Installs get their updates from it.                                 |

The production link is the multisig link of `pear.json`, and `pear multisig link` prints it. It comes from `publicKeys`, `quorum` and `namespace`, so a change to one of them gives a different link.

> [!NOTE]
> The multisig has one signing key and a quorum of 1 for now. The production link changes when the final signers are set.

The production link has no release yet.

## Installing Distributables

Once the `pear://<key>` upgrade link is seeding the build deployment folder the CLI standalone binary can be installed peer-to-peer directly onto the system with Pear:

```sh
npx pear-install pear://<key>
```

## Scripts

- `npm run inline-worker` - update the committed worker and its runtime dependencies (maintainers, see [Workers](#workers))
- `npm start` - run the collector in dev mode (`bare bin.mjs collect --no-updates`)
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
- `index.js` - the class that the package exports, in the collect mode or the read-only mode
- `lib/collector.js` - the collect mode: finds installs, reads their samples and writes totals
- `lib/network.js` - the topics, the blind peers and the sessions with installs and other collectors
- `lib/logs.js` - the install logs of the app
- `lib/log.js` - one install log: checks its join entry and reads its samples
- `lib/local.js` - the local database
- `lib/count.js` - the count step: writes the totals of the marked periods
- `lib/reader.js` - the read-only mode: reads the shared database with the read token
- `lib/shared.js` - the shared database with the totals
- `lib/rows.js` - the keys of the rows in the two databases
- `lib/json.js` - the values of the rows
- `lib/totals.js` - makes the sample rows and counts the totals
- `lib/metrics.js` - the metrics in a sample and their types
- `lib/types.js` - the metric types: `counter`, `flag`, `state` and `gauge`
- `lib/keys.js` - creates, saves and loads the keys in `collector.json`
- `lib/read-token.js` - encodes and decodes the read token
- `lib/repl.js` - the terminal commands
- `scripts/dev-*.js` - local test network and fake install
- `scripts/make.js` - standalone builder with host selection, signing, and notarization support
- `test/*.js` - brittle-bare tests, one file for each module, with shared helpers in `test/helpers/`
- `docs/` - how the collector reads logs, counts totals and works with other collectors, and the glossary

## Troubleshooting

- `INVALID_URL: Invalid URL 'pear://<YOUR_KEY_HERE>'` means the placeholder `upgrade` link in `package.json` has not been replaced. Run `pear touch`, then put the generated `pear://...` link in `package.json`.
- If updates do not trigger, verify `package.json` contains a valid `upgrade` Pear link and that peers are seeding the target drive.
- If `npm run make` fails on unsupported hosts, run a specific `make:<platform>-<arch>` script or build on a supported host.
- `no keys in <dir>: run init first` means that the storage directory has no `collector.json`. Make sure that you are in the project folder of the app, or that `--storage` is correct. For a new app, run `init`.
- `no package.json with a name in this folder: give --storage <dir>` means that the current folder is not the project folder of an app. Change to that folder, or give `--storage`.
- `<dir> already has keys` means that `init` found `collector.json`. To print the tokens, use `tokens`.
- `<file> already has a metrics token` means that `pear.json` has a token from an earlier `init`. To print the tokens of that app, use `tokens`. For new keys, see [Choose a scenario](#choose-a-scenario).
- `no read token in <dir>` means that `collector.json` is from an earlier version. Run `init` in a new storage directory.
- `skipped <log key>: no valid start` usually means that the install has an earlier version of pear-metrics.
- If a new collector writes no totals, it is not a writer yet. Make sure that a collector that can write is online. The new collector asks again each minute.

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
