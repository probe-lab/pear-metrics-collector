# How the collector counts totals

This document explains the rows that the collector writes, and when it writes them. The [README](../README.md#what-is-written-when) has a short form.

## Periods and groups

The collector counts one total for each period and group. A period is 5 minutes (`5m`), 1 hour (`1h`) or 1 day (`1d`), in UTC. Thus each sample is in three periods. The name of a period is its start time, such as `2026-12-02T10:05`.

The collector keeps the sample rows per 5 minutes. The total of a longer period adds up the sample rows of all short periods in it. It is not the sum of the short totals: an install counts one time in the total of a day, with its last flag and state of the day, and the gauges are taken over all samples of the day.

The period of a sample comes from the `time` field of the sample, thus from the clock of the install. The group comes from three fields of the sample: `<version>/<platform>/<process>`.

## The rows

| Row                                          | Database | What it holds                                                   |
| -------------------------------------------- | -------- | --------------------------------------------------------------- |
| `inst/<log key>/info`                        | Local    | The time when the collector accepted the log                    |
| `inst/<log key>/latest`                      | Local    | The newest sample that the collector read, and its entry number |
| `samples/<period>/<group>/<log key>/<entry>` | Local    | What one sample adds to the totals, per period of 5 minutes     |
| `dirty/<length>/<period>/<group>`            | Local    | A mark: the total of this period and group has new sample rows  |
| `counted`                                    | Local    | The time of the last count                                      |
| `agg/<group>/<length>/<period>`              | Shared   | The total, as `{ "count": <samples>, "value": <total> }`        |
| `writer/<log key>`                           | Shared   | One row for each collector that a writer added                  |

The local database stays on the machine of the collector. It has data about each install, so the collector never shares it. The shared database has only the totals, because each holder of the read token gets each row in it. `cat` in the terminal shows only the value of a total, not its count.

## From a sample to a row

When the collector reads a sample, it writes these rows in one batch: `inst/<log key>/latest`, the sample row and one mark for each length. The marks and the row are in the same batch, so the marks stay after a restart.

Counters in a sample are running totals since pear-metrics started its counters. Thus the sample row has the difference to the sample before it in the same log. Each sample also has a `start` field: the time when the counters started at 0. pear-metrics sets it at each `enable()`, for example after a restart of the app. If `start` changes, the sample row has the full counters of the sample.

The values of flags, states and gauges go into the sample row as they are.

A sample row depends only on the log: on the sample and on the sample before it. If the collector reads a sample two times, it writes the same row again.

## When a total is written

One time each minute, the collector does the count:

1. It saves the time in `counted`.
2. If it is not a writer of the shared database, it asks to be added and stops here (see [Writers](collectors.md#writers)).
3. It finds the marks of the periods that are over. A period is over 1 minute after its end.
4. It skips each mark whose total is in the shared database already, until the grace time of the period is over (see [Late samples](#late-samples)). These marks stay.
5. For each other mark, it adds up all sample rows of the period and group again. For the total of a day, it reads the sample rows of each 5 minutes of that day.
6. It writes each total that has more samples than the row in the shared database. One entry of the shared database holds 250 totals at most. More totals go into the next entries.
7. It removes the marks that it counted.
8. It removes the sample rows that no total needs: when the grace time of each period that a row is in is over. That is 1 day after the end of its day.
9. It drops the old entries of the install logs (see [Retention](install-logs.md#retention)).

For example, a sample from 10:03 UTC is in the period `5m/2026-12-02T10:00`. The period ends at 10:05 and is over at 10:06. The first count at or after 10:06 writes the total, thus between 10:06 and 10:07. The total of the hour `1h/2026-12-02T10:00` is written between 11:01 and 11:02, and the total of the day `1d/2026-12-02T00:00` between 00:01 and 00:02 the next day. A dashboard gets no row for a period while the period runs.

The collector writes the totals before it removes the marks. If the collector stops between the two steps, it counts the same totals again at the next count. The result is the same, so it does not write them again.

In the terminal, `cat agg/<group>/<length>/<period>` also shows a total that the collector did not write yet. The collector counts it from the sample rows at that time.

## Late samples

A sample can come after the count of its period. For example, the install was offline, or the collector gets the log later from a blind peer or from another collector.

Each period has a grace time after its end. In this time, a late sample still counts in the total of the period:

| Period    | Grace time | The total is final at |
| --------- | ---------- | --------------------- |
| 5 minutes | 1 hour     | 1 hour after the end  |
| 1 hour    | 1 hour     | 1 hour after the end  |
| 1 day     | 1 day      | 1 day after the end   |

The grace time is the length of the period, and at least 1 hour. 1 hour is also the default limit of an outage (see [Outages](install-logs.md#outages)). Thus a collector that was offline for a short time still counts the samples that it missed.

The collector counts each total two times at most:

1. At the first count after the period is over, as in [When a total is written](#when-a-total-is-written).
2. At the first count after the grace time is over, if late samples came. The mark of a late sample stays until then.

For example, the total `5m/2026-12-02T10:00` is written between 10:06 and 10:07. A sample for it that comes at 10:30 is counted between 11:05 and 11:06. A sample for it that comes after 11:05 does not count in this total. It still counts in the totals of its hour and its day, if their grace time is not over.

Thus the totals of different lengths can disagree: the counters of the 5 minutes of an hour can add up to less than the counter of the hour.

A sample whose day is past its grace time counts in no total. The collector keeps the sample rows of a day until then.

## Two totals for one period

Two collectors can count different totals for the same period, because one of them has more install logs at that time. Each collector writes only a total with more samples than the row that is in the shared database.

The shared database keeps the row with the higher count. With an equal count, it keeps the row with the greater bytes. Thus the result does not depend on the sequence of the entries, and all collectors and dashboards see the same rows.

The shared database does not merge two totals. It keeps one of them. If two collectors have different installs, the kept total does not include the installs of the other collector.

## Samples that do not count

When a sample does not count, the collector prints `skipped <log key>: <reason>` after the `sample` line:

| Reason                     | Cause                                                                                                                |
| -------------------------- | -------------------------------------------------------------------------------------------------------------------- |
| `no valid time`            | The `time` field is not an integer                                                                                   |
| `no valid start`           | The `start` field is not an integer. The usual cause is an earlier version of pear-metrics.                          |
| `no valid version`         | The `version` field is not a valid name                                                                              |
| `no valid platform`        | The `platform` field is not a valid name                                                                             |
| `no valid process`         | The `process` field is not a valid name                                                                              |
| `a metric is not valid`    | A metric has a value of the wrong type, such as a negative counter                                                   |
| `a counter dropped`        | A counter is lower than in the sample before it, and `start` did not change                                          |
| `too old or too far ahead` | The grace time of the day of the sample is over, or the time is more than 5 minutes after the clock of the collector |

A valid name has up to 32 letters, digits or `. _ + -`, and starts with a letter or a digit.

After a sample with one of the first six reasons, the collector compares the next sample with the last valid sample. Thus the counters of the bad sample are not lost: the next sample adds them.

An entry that is not a sample, or that the collector cannot unseal, gets no line and does not count.

## Removed rows

`rm` in the terminal removes rows from the local database and from the shared database. A remove in the shared database always applies. A later total for the same period and group brings the row back.

`rm` does not block an install. The collector saves the install again with its next sample. A removed total comes back when its period gets a new sample, because the next count then writes it again.

The two databases only grow. A removed row does not free disk space.
