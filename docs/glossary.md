# Glossary

The terms of [pear-metrics], pear-metrics-collector, [pear-dashboard] and [hyperant]. Each term has one meaning in the documents of these repositories. The words under _Avoid_ are other words for the same thing. Do not use them.

## People and components

**Developer**:
The person or company that makes a Pear app and runs its collectors.
_Avoid_: owner, operator, admin

**User**:
The person who uses an install of the app, and who decides to opt in.
_Avoid_: end user, client, customer

**pear-metrics**:
The package inside the app that takes samples and writes them to the install log.
_Avoid_: SDK, agent, client library

**Collector**:
A process of the developer that reads the install logs of one app and writes the totals. The terminal app pear-metrics-collector is one, and Pear Dashboard in the collect mode is one.
_Avoid_: aggregator, server, trusted writer, backend

**Reader**:
A process that reads the totals with the read token and writes nothing.
_Avoid_: viewer, client, consumer

**Pear Dashboard**:
The desktop app that shows the totals of one app. It is a reader, or a collector in the collect mode.
_Avoid_: UI, frontend, monitor

**Blind peer**:
A peer that holds the install logs and the shared database of an app while other peers are offline. It cannot read them.
_Avoid_: pinning server, mirror, seeder, relay

**hyperant**:
A set of ants that counts the DHT traffic of all Pear apps and writes the DHT dataset.
_Avoid_: crawler, ants-watch

**Ant**:
One DHT server node of hyperant, at a selected place in the keyspace of the DHT.
_Avoid_: probe, sensor

**Mode**:
How the `Collector` class runs: the collect mode or the read-only mode. The mode is not the scenario.
_Avoid_: scenario, role

## The install side

**Install**:
One copy of the app on one device, from one opt-in to the next opt-out. A new opt-in makes a new install with a new install log.
_Avoid_: installation, device, client, user

**Opt-in**:
The choice of the user to send metrics. Metrics are off until the user opts in.
_Avoid_: consent, activation

**Install log**:
The append-only log of one install. Its first entry is the join entry, and each later entry is a sample.
_Avoid_: metrics log, writer log, app autobee, feed

**Log key**:
The public key of an install log. It is the ID of an install.
_Avoid_: install key, install ID, `INSTALL_KEY`

**Entry**:
One item in an install log, with a number that starts at 0.
_Avoid_: block, record, message

**Join entry**:
Entry 0 of an install log. A collector accepts a log only if its first entry is a join entry.
_Avoid_: admission entry, token proof, header

**Sample**:
An entry with the values of the metrics of one install at one time.
_Avoid_: measurement, data point, event, report

**Sealed entry**:
An entry that is encrypted to the collector public key. Only a collector can read it.
_Avoid_: encrypted sample, private sample

**Process**:
The JavaScript runtime of an install that took a sample, such as `worker`. Each sample has a process tag.
_Avoid_: runtime, thread

**Retention**:
The time that an install and a collector keep each entry of an install log. The default is 7 days.
_Avoid_: TTL, expiry

## Metrics

**Metric**:
One named value in a sample, with a metric type.
_Avoid_: stat, measure, field

**Counter**:
A metric that counts how often something occurred since `start`. Its total is how often it occurred in a period.
_Avoid_: count, tally

**Flag**:
A metric that is yes or no. Its total is the number of installs that last said yes.
_Avoid_: boolean, switch

**State**:
A metric with one value from a fixed list. Its total is the number of installs that last had each value.
_Avoid_: enum, category

**Gauge**:
A metric that goes up and down. Its total is the p50 and the p99 over the installs.
_Avoid_: level, reading

**Start**:
The time when pear-metrics started its counters at 0. It changes at each `enable()`, for example after a restart of the app.
_Avoid_: boot time, launch time

**Firewalled**:
A flag that is yes when other peers cannot connect to the DHT node of the install directly.
_Avoid_: unreachable, behind NAT

**NAT type**:
A state that tells how the network of the install changes its ports: `open`, `consistent`, `random` or `unknown`.
_Avoid_: NAT kind, NAT class

**Punch**:
One holepunch of the DHT node of the install, counted by kind: `consistent`, `random` or `open`. There is no count of the punches that succeed.
_Avoid_: holepunch attempt, traversal

**Request**:
A DHT request of the install, counted as responses and timeouts.
_Avoid_: query, call

**Connect**:
A connection of a swarm of the app: attempted and opened as client, opened as server.
_Avoid_: dial, link

**Loop lag**:
The delay of the event loop of the process. A sample has its p50 and its p99.
_Avoid_: event loop delay, latency, jank

## The collector side

**Accept**:
The decision of a collector to read a log, because its first entry is a join entry.
_Avoid_: admit, register

**Start value**:
The newest sample of a log when a collector first sees the log. The collector saves it and does not count it.
_Avoid_: baseline, first sample

**Period**:
A time in UTC of one length: 5 minutes, 1 hour or 1 day. It has the name of its start time, such as `1h/2026-12-02T10:00`. Each total is for one period.
_Avoid_: bucket, time slot, window, interval

**Group**:
The version, the platform and the process of a sample. Each total is for one group.
_Avoid_: series, label set, key

**Total**:
The value of all samples of one group in one period, counted from all installs that a collector has.
_Avoid_: aggregate, view, agg, summary

**Sample row**:
What one sample adds to its total, in the local database.
_Avoid_: delta, change

**Mark**:
A row in the local database that tells that a total has new sample rows.
_Avoid_: dirty flag, dirty row

**Count**:
The step that a collector does one time each minute. It adds up the sample rows of each marked period that is over and writes the totals.
_Avoid_: count step, summarize, aggregation, flush

**Grace time**:
The time after the end of a period in which a late sample still counts in its total: 1 hour for 5 minutes and for an hour, 1 day for a day. At its end the collector counts the total one more time, and the total is final.
_Avoid_: late window, lateness, allowed delay

**Local database**:
The database of one collector with the rows about each install. It stays on the machine of the collector. It is in the RocksDB of the Corestore, next to the cores, and is not a Hyperbee.
_Avoid_: private database, installs database, cache

**Shared database**:
The encrypted database of one app with the totals. All collectors of the app write it, and each reader reads it.
_Avoid_: app autobee, totals database, metrics database, view

**Writer**:
A collector that can write to the shared database. The first collector is one, and each writer can add another.
_Avoid_: trusted writer, admin, owner

**Outage**:
The time between the last count of a collector and its next start.
_Avoid_: downtime, gap

## Keys and access

**Metrics token**:
The text that is in each copy of the app. It has the referrer, the blind peers and, in the sealed scenario, the collector public key.
_Avoid_: app token, invite, app key, config, `APP_TOKEN`

**Referrer**:
The key in the metrics token from which the topic of the app comes. The blind peers keep the install logs of the app under this key.
_Avoid_: app key, app ID, `APP_DB_KEY`

**Collector key pair**:
The key pair of the developer for all collectors of the app. Its secret half is the collector secret key, and its public half is the collector public key.
_Avoid_: seal key, master key, `COLLECTOR_KEY`

**Collector secret key**:
The secret half of the collector key pair, in `collector.json`. It opens sealed entries and lets a collector become a writer.
_Avoid_: private key, admin key

**Read token**:
The text that gives read access to the totals of one app. It has the key of the shared database, the key that decrypts it and the blind peers.
_Avoid_: dashboard key, view key, `READ_TOKEN`

**`collector.json`**:
The file in the storage directory of each collector with the metrics token, the collector secret key and the read token.
_Avoid_: keys file, config

**Scenario**:
What the metrics token lets a holder do with the samples: sealed or public. The scenario is not the mode.
_Avoid_: mode, privacy level

**Sealed scenario**:
The default scenario. The samples are sealed entries, and only collectors can read them.
_Avoid_: private scenario, encrypted mode

**Public scenario**:
The scenario in which the samples are plain. Each holder of the metrics token can read them.
_Avoid_: open scenario, plain mode

## Network

**Topic of the app**:
The DHT topic that comes from the metrics token. Collectors announce on it, and installs and other collectors find them there.
_Avoid_: swarm topic, app topic key

**Topic of the shared database**:
The DHT topic that comes from the key of the shared database. Collectors announce on it, and readers find them there.
_Avoid_: database topic, read topic

**Node that sends**:
The DHT node that pear-metrics uses to send the install log. Its metrics include the requests and punches of the sends.
_Avoid_: sender node, metrics node

## DHT dataset (Milestone 2)

**DHT dataset**:
The counts of DHT traffic of all Pear apps that hyperant writes, such as servers, clients and lookups per topic.
_Avoid_: DHT autobee, network data, DHT metrics database

## Holepunch building blocks

**Bare**:
The small JavaScript runtime on which all parts of the system run.

**Pear**:
The platform and the CLI that deploy and update apps peer to peer.

**DHT**:
The distributed hash table of Holepunch (HyperDHT), through which peers find each other and connect.

**Hyperswarm**:
The module that joins topics on the DHT and opens connections to peers.

**Hypercore**:
A signed append-only log. An install log is a Hypercore.

**Hyperbee**:
A key-value database on a Hypercore.

**Autobee**:
A Hyperbee with more than one writer. The shared database is an Autobee.

**Corestore**:
A store that holds many Hypercores on one disk.

## Terms from the SOW

The SOW uses some terms that the code no longer has:

| SOW term             | Term now                                                                 |
| -------------------- | ------------------------------------------------------------------------ |
| App autobee          | Install logs, and the shared database for the totals                     |
| `APP_DB_KEY`         | Referrer, and the key of the shared database in the read token           |
| `APP_SECRET`         | No term. A collector accepts a log by its join entry.                    |
| `APP_TOKEN`          | Metrics token                                                            |
| `COLLECTOR_KEY`      | Collector key pair. A writer of the shared database has its own log key. |
| `INSTALL_KEY`        | Log key                                                                  |
| View, aggregate view | Total                                                                    |
| Bucket               | Period                                                                   |
| Trusted writer       | Writer                                                                   |
| REPL                 | Terminal commands                                                        |

[pear-metrics]: https://github.com/probe-lab/pear-metrics
[pear-dashboard]: https://github.com/probe-lab/pear-dashboard
[hyperant]: https://github.com/probe-lab/hyperant
