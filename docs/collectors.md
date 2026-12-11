# How collectors work together

This document explains the keys of an app and how collectors share the install logs. It also explains how they write to one shared database. It also explains how a reader in the read-only mode gets the totals. To add a collector, do the steps in the [README](../README.md#add-a-collector).

## Keys and tokens

`init` saves three fields in `collector.json`:

| Field                | What it holds                                                                                              |
| -------------------- | ---------------------------------------------------------------------------------------------------------- |
| `token`              | The metrics token: the referrer key, the blind peers and, in the sealed scenario, the collector public key |
| `collectorSecretKey` | The secret half of the collector key pair, as hex                                                          |
| `readToken`          | The read token: the key of the shared database, the key that decrypts it and the blind peers               |

The metrics token is in each copy of the app, in `pear.json`. The DHT topic of the app is made from its referrer key. The blind peers keep the install logs under the same key.

The collector secret key unseals the samples in the sealed scenario. It also lets a collector into the session of the writers, in the two scenarios. In the sealed scenario, it also lets a collector into the session of the collectors.

An app has one read token. A holder of the read token can read the totals, but cannot write to the shared database. You cannot take the read token back from a holder. The blind peers hold the shared database, but they cannot read it.

## Topics and sessions

| Where                                | Made from                                                             | Who is there                                          | What goes there                                              |
| ------------------------------------ | --------------------------------------------------------------------- | ----------------------------------------------------- | ------------------------------------------------------------ |
| The DHT topic of the app             | The metrics token                                                     | Collectors announce. Installs and collectors look up. | Install logs                                                 |
| The DHT topic of the shared database | The key of the shared database                                        | Collectors announce. Readers look up.                 | The data of the shared database                              |
| The session of the collectors        | The collector secret key, or the metrics token in the public scenario | Collectors                                            | The names of the logs that a collector accepted              |
| The session of the writers           | The collector secret key                                              | Collectors                                            | Requests to be a writer, and the data of the shared database |

Only collectors announce on the two topics. A peer that connects gets only the data that it asks for. The collector does not replicate its full store with a peer.

## Several collectors

An install connects to three collectors at most. Thus a collector does not get each install directly. The collectors find each other on the topic of the app, and each collector tells the others which install logs it accepted.

A collector that gets a new log this way copies its first entry and its newest entry, and then each new entry. A collector that starts later also gets the installs that stopped before it started, if one other collector is online. It does not count their old samples (see [Old samples](install-logs.md#old-samples)).

In the sealed scenario, a collector gives its list of logs only to collectors with the same collector secret key. In the public scenario, each holder of the metrics token can get the list.

## Writers

The shared database is in the store of the first collector, which ran `init`. That collector is the first writer. Each other collector must become a writer before it can write totals:

1. The new collector opens the shared database with the key from the read token.
2. It names its own log of the shared database to each collector in the session of the writers.
3. A collector that can write adds it. The shared database then has the row `writer/<log key>`.
4. At its next count, the new collector writes the totals of all marked periods.

Only a collector with the collector secret key can get into the session of the writers, in the two scenarios. Each writer can add a writer. The shared database applies only the entries of the first writer and of the writers that were added. A writer stays a writer: the shared database has no way to remove one.

Until a writer adds it, the new collector reads samples and keeps the sample rows and the marks. It asks again each minute. In this time, it does not write totals, it does not remove old sample rows and it does not drop old entries of install logs.

Thus a new collector needs a collector that can write, online at the same time, one time. After that, it needs no other collector to start or to write.

Two collectors can count different totals for the same period. [Two totals for one period](totals.md#two-totals-for-one-period) explains which total the shared database keeps.

## Readers

A reader is a `Collector` in the read-only mode. It needs only the read token. It joins no topic and announces nothing.

The reader connects to each blind peer of the read token. It also looks up the topic of the shared database, and connects to the collectors that it finds. It keeps its own copy of the totals in its store, and can read that copy without a connection.

When a connection closes, the reader tries again after 1, 2, 5, 15, 30 and then each 60 seconds. It adds a random time of up to half of each wait, so that all readers do not connect at the same time. After a connection that stayed open for 10 seconds, the next try starts again from the first wait.

A collector has a new key after a restart. Thus when the reader has no connection to a collector, it looks up the topic again.

Without a blind peer in the read token, a reader gets new totals only while a collector is online.
