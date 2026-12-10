# How the collector reads install logs

Each install writes its samples to one log, the install log. This document explains how the collector finds the logs, which entries it reads, and what it does after an outage. The [README](../README.md#scenarios) has a short form.

## Where the logs come from

| Source            | How the collector gets the log                                                                                                |
| ----------------- | ----------------------------------------------------------------------------------------------------------------------------- |
| An install        | The install connects to the collector on the DHT topic of the app and names its log.                                          |
| A blind peer      | The blind peer names the logs that it holds for the app: 32 when the collector connects, then each log that gets a new entry. |
| Another collector | The collector names the logs that it accepted (see [Several collectors](collectors.md#several-collectors)).                   |

The collector also puts each log that it reads on the blind peers of the metrics token.

After a restart, the collector opens again each log that is in its local database. It does not wait for a peer to name the log.

## New logs

The first entry of an install log is a join entry. When the collector gets a new log, it downloads only the first entry and checks it:

- If the first entry is a join entry, the collector accepts the log. It writes `inst/<log key>/info` and prints `accepted <log key>`.
- If the first entry is not a join entry, the collector rejects the log and prints `rejected <log key>`. It does not check the log again until it starts again.

In the sealed scenario, the join entry is sealed to the collector key. Thus the collector rejects a log that an install sealed to a different key.

If no connected peer has the first entry, the collector does not reject the log. For example, a blind peer removed the entries of the log. The collector forgets the log, and checks it again when a peer names it again.

## Old samples

The collector does not read the samples that a log had before the collector saw it. From a new log, it downloads two entries: the join entry and the newest entry.

The newest sample is the start value of the counters. The collector saves it as `inst/<log key>/latest` and does not count it. Thus it prints `accepted` and no `sample` line. It counts from the next sample. For a counter, that is the difference to the start value.

A log without a sample has no start value. Its first sample counts with its full counters. This is also true when the newest entry is not a valid sample.

This is the same for a log from an install, from a blind peer and from another collector. Thus the totals of a new collector start with the period of its start. The totals of the time before are in the shared database, if a collector was online at that time. Samples that no collector read at their time are in no total.

`cat inst/<log key>/latest` shows a start value as it shows each other sample. The row does not tell that the collector did not count the sample.

## Outages

At each count, one time each minute, the collector saves the time in the row `counted`. At its next start, it compares that time with the clock:

| Time since the last count          | What the collector does with each saved log                               |
| ---------------------------------- | ------------------------------------------------------------------------- |
| 1 hour or less                     | It reads and counts each entry that it missed.                            |
| More than 1 hour, or no saved time | It downloads the newest entry as the start value, and no entry before it. |

After an outage of more than 1 hour, the collector waits for the first peer of each log. That peer tells the collector the length of the log now.

`--max-outage <minutes>` sets the limit. With `--max-outage 0`, the collector reads the entries that it missed after an outage up to the retention (see [Retention](#retention)). With a limit above 0, the periods of a longer outage have no totals from this collector. A collector that was online at that time has them.

A sample that the collector reads after an outage counts only in the totals whose grace time is not over: 1 hour after the end of its 5 minutes or its hour, 1 day after the end of its day (see [Late samples](totals.md#late-samples)). With a limit of 0 or of more than 1 day, the collector can read samples whose day is past its grace time. It skips them with `too old or too far ahead`.

## Retention

The collector and the install keep each entry of an install log for 7 days. Then they drop the entry from their disk. The totals in the shared database stay.

The collector drops only the entries that it read. It keeps the first entry and the newest entry that it read, because a collector that gets the log later reads these two. The install also keeps its first entry and its newest entry.

A log holds no time for each entry. Thus one time each day, at the count, the collector saves two values in the local data of the log: the time and the entry that it read last. It then drops the entries before the entry of a saved time that is more than 7 days old. An entry goes when it is 7 to 8 days old.

Only a writer of the shared database drops entries. A collector that is not a writer stops its count early (see [When a total is written](totals.md#when-a-total-is-written)).

`--retention <days>` sets the time. The install has its own setting, with the same default (see [pear-metrics](https://github.com/probe-lab/pear-metrics#retention)). After an outage of more than the retention, the collector does not read the entries that it missed, also with `--max-outage 0`. The install can have dropped them.

The disk space comes back when the storage compacts its files. This can take some days.

## Entries that are gone

A blind peer does not drop old entries. When it holds more than its limit, which is 100 GB by default, it removes all entries of the logs that changed least recently. It keeps the entries that come after them.

Thus the next entry that the collector waits for can be gone. One time each minute, the collector checks the connected peers of the log. If each of them tells that it does not have the entry, the collector goes on at the newest entry, as with a new log. The newest sample is the start value and does not count.

The collector keeps waiting in these conditions:

- No peer of the log is connected. An install that is offline can still have the entry.
- A peer has the entry.
- A peer did not answer yet.

Thus an install that is offline, or a slow peer, does not make the collector skip samples.

A blind peer that removed the entries of a log cannot prove the length of the log to some collectors. These are the collectors that did not have that length before. That collector waits until the install or a different collector connects.
