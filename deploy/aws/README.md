# Hoofbeat on AWS

One CloudFormation template, [`hoofbeat.yaml`](hoofbeat.yaml). There is nothing to build, and no server to log in to.

> [!WARNING]
> This has run on AWS only since 24 December 2026. [What was tried](#what-was-tried) has the details. Do the first install with time to spare, and [practise a restore](#restore-a-snapshot) before you rely on it.

## The plan

| Step | What                                                                | Time                      |
| ---- | ------------------------------------------------------------------- | ------------------------- |
| 1    | Collect what is on the [checklist](#what-you-need)                  | Slack and domain: minutes |
| 2    | [Choose an admin token](#1-choose-an-admin-token)                   | 1 minute                  |
| 3    | [Create the stack](#2-create-the-stack)                             | 5 to 15 minutes           |
| 4    | [Point the domain](#3-point-the-domain-at-it) at it and sign in     | Minutes, sometimes hours  |
| 5    | [Set up alerts](#4-set-up-alerts-and-other-settings), and test them | 10 minutes                |
| 6    | [Let something else watch Hoofbeat](#5-watch-the-watcher)           | 5 minutes                 |
| 7    | [Practise a restore](#restore-a-snapshot), once                     | 30 minutes                |

## What you need

- [ ] A **released version** of Hoofbeat, and `ghcr.io/lgtmoose/hoofbeat` set to public. The instance downloads it without signing in.
- [ ] An **AWS account and a region**, and someone who may create IAM roles there.
- [ ] A **domain name** for Hoofbeat, such as `hoofbeat.example.com`, and access to its DNS.
- [ ] A **Slack app** with the `chat:write` permission, installed in your workspace, its bot token (`xoxb-…`), and a channel that the bot was invited to.
- [ ] A second channel for when Slack is down. For **email**, an SMTP address, user and password from a sender that may send from your domain, such as Amazon SES outside its sandbox.
- [ ] A **second monitor** that runs somewhere else. See [step 5](#5-watch-the-watcher).
- [ ] On your computer: [AWS CLI version 2](https://docs.aws.amazon.com/cli/latest/userguide/getting-started-install.html), signed in, and its [Session Manager plugin](https://docs.aws.amazon.com/systems-manager/latest/userguide/session-manager-working-with-install-plugin.html). The console's **EC2 → Connect → Session Manager** works without the plugin.

The commands below call the stack `hoofbeat`. If you use another name, change it everywhere, in `/hoofbeat/…` too.

## What it makes

```
Internet ── 80, 443 ── one Arm instance ── its own encrypted volume (/data) ── daily snapshots
                       Caddy → Hoofbeat         kept when the stack goes       14 kept
```

- **One instance**, in a group that keeps exactly one running. If the machine breaks, AWS starts another, which takes the volume and the address. The volume can only be attached to one instance, so there are never two copies.
- **Caddy** gets and renews the HTTPS certificate. While Hoofbeat restarts, requests wait for up to 30 seconds instead of failing.
- **No SSH.** You get a shell with Session Manager. Only ports 80 and 443 are open.
- **Secrets** are encrypted in Parameter Store. The instance can read only `/hoofbeat/…`, and attach only its own volume and address. The containers can't reach the instance's AWS credentials.

**Why not Fargate?** Hoofbeat's data is two files that one process holds open, so they need a disk that outlives the process. A disk that ECS attaches to a service is [always a new one, and is deleted when the task ends](https://docs.aws.amazon.com/AmazonECS/latest/developerguide/ebs-volumes.html). A network folder (EFS) isn't safe for SQLite's log.

### Cost

About **$19 a month** in `us-east-1`, before tax and discounts. Prices are from the [AWS price list](https://docs.aws.amazon.com/awsaccountbilling/latest/aboutv2/price-changes.html) of December 2026, for 730 hours.

| What                                        | A month |
| ------------------------------------------- | ------- |
| `t4g.small`, 2 cores and 2 GB, $0.0168/hour | $12.26  |
| Public IPv4 address, $0.005/hour            | $3.65   |
| Volumes, 8 + 20 GB at $0.08                 | $2.24   |
| Snapshots, $0.05 a GB that is really used   | $0.50–2 |

Data sent to the internet, and a processor that is busy all day, cost extra. A load balancer with an AWS certificate instead of Caddy would add about $24: $16.43, its two addresses for $7.30, and traffic. It would not make Hoofbeat more available, because there is still one copy.

## Install

### 1. Choose an admin token

```bash
aws ssm put-parameter --type SecureString --name /hoofbeat/HOOFBEAT_TOKEN --value "$(openssl rand -hex 24)"
```

You sign in with it. To see it, now or later:

```bash
aws ssm get-parameter --with-decryption --name /hoofbeat/HOOFBEAT_TOKEN --query Parameter.Value --output text
```

### 2. Create the stack

Take `hoofbeat.yaml` from the release that you install.

```bash
aws cloudformation deploy --stack-name hoofbeat --template-file hoofbeat.yaml --capabilities CAPABILITY_IAM \
  --parameter-overrides Domain=hoofbeat.example.com Version=0.1.0 AvailabilityZone=us-east-1b &&
  aws cloudformation update-termination-protection --stack-name hoofbeat --enable-termination-protection
```

It is done when Hoofbeat runs. If it isn't within 15 minutes, AWS removes everything but the empty volume, and the stack stays behind as `ROLLBACK_COMPLETE`. AWS can't install into such a stack, so delete it before you try again:

```bash
aws cloudformation delete-stack --stack-name hoofbeat &&
  aws cloudformation wait stack-delete-complete --stack-name hoofbeat
```

Delete the empty volume too. To see what went wrong, add `--disable-rollback` to the next try, [open a shell](#open-a-shell) and read `/var/log/cloud-init-output.log` and `sudo hoofbeat logs`. That stack ends as `CREATE_FAILED`, and must be deleted in the same way.

### 3. Point the domain at it

```bash
aws cloudformation describe-stacks --stack-name hoofbeat --query 'Stacks[0].Outputs' --output table
```

Make an `A` record for the domain with the `Address`. Once it works everywhere, `https://hoofbeat.example.com` opens, and you can sign in. The certificate can take a minute or two, and until then the browser shows an error. Caddy asks for it again and again, but waits longer each time. If the record is right and the page still doesn't open, run `sudo systemctl restart caddy` in a shell.

### 4. Set up alerts, and other settings

Every [setting in the README](../../README.md#settings) is a parameter with its name. Nothing in the template changes. This way the secret isn't kept in your shell's history:

```bash
read -rs secret   # paste the token, then press Enter
aws ssm put-parameter --overwrite --type SecureString --name /hoofbeat/HOOFBEAT_SLACK_TOKEN --value "$secret"
aws ssm put-parameter --overwrite --type SecureString --name /hoofbeat/HOOFBEAT_SLACK_CHANNEL --value "#alerts"
```

For email, set `HOOFBEAT_SMTP_URL` (for SES, `smtps://<user>:<password>@email-smtp.<region>.amazonaws.com`, with `/`, `+` and `=` in the password written as `%2F`, `%2B` and `%3D`), `HOOFBEAT_EMAIL_FROM` and `HOOFBEAT_EMAIL_TO`. The first two also let you [invite people](../../README.md#people-and-roles), who then get a link in a mail. Without mail, the People page shows you the link to give them. In its sandbox, SES sends only to addresses that you verified there.

To let them sign in with GitHub, set `HOOFBEAT_GITHUB_ID` and `HOOFBEAT_GITHUB_SECRET`. The callback address of the OAuth app is `https://hoofbeat.example.com/login/github/callback`.

Set all the parameters of a channel first, because Hoofbeat doesn't start with half of them. Then run `sudo hoofbeat restart` in [a shell](#open-a-shell). It says what is wrong if Hoofbeat doesn't start. To remove a setting, use `aws ssm delete-parameter` and restart.

Send a test to every channel:

```bash
curl -X POST -H "Authorization: Bearer <admin token>" https://hoofbeat.example.com/api/v1/alerts/test
```

### 5. Watch the watcher

If this instance, its network or its region is down, Hoofbeat can't tell you. So something that runs elsewhere has to notice that it went quiet:

1. On another monitor, make a check that expects a call every minute, and warns you after 5 minutes without one. A hosted one will do, or a second Hoofbeat in another region: `https://<other>/p/<key>/hoofbeat?schedule=every+1+minute`.
2. Set `HOOFBEAT_HEARTBEAT_URL` to the address that it gives you, as in step 4, and restart.

Hoofbeat calls it only while jobs are checked, events are stored, alerts get through and the disk has space. Have that monitor warn you in a different way than Hoofbeat does.

## Look after it

### Open a shell

```bash
aws ssm start-session --target "$(aws ec2 describe-instances --output text --query 'Reservations[].Instances[].InstanceId' \
  --filters Name=tag:hoofbeat,Values=hoofbeat Name=instance-state-name,Values=running)"
```

| Command                           | What it does                                                    |
| --------------------------------- | --------------------------------------------------------------- |
| `sudo hoofbeat status`            | Shows the version, any problems and the space on the volume     |
| `sudo hoofbeat logs`              | Shows the last 200 messages. They hold project keys             |
| `sudo hoofbeat restart`           | Restarts with the settings as they are now                      |
| `sudo hoofbeat upgrade <version>` | Installs a version, and goes back by itself if it doesn't start |
| `sudo hoofbeat rollback`          | Goes back to the version from before the last upgrade           |

### What each change interrupts

| Change                             | Hoofbeat is away for                                  | What is lost                                            |
| ---------------------------------- | ----------------------------------------------------- | ------------------------------------------------------- |
| Settings, restart, upgrade         | 3 to 10 seconds. Requests wait                        | Nothing, unless a sender gives up sooner                |
| An upgrade that doesn't start      | Half a minute to a minute                             | What is sent more than 30 seconds before it is back     |
| Rollback                           | 3 to 30 seconds                                       | If the database changed: what came in since the upgrade |
| Another size, newer template or OS | Expect 3 to 5 minutes                                 | What is sent meanwhile                                  |
| The machine breaks                 | Expect 2 to 10 minutes, without anyone doing anything | The same                                                |
| Restoring a snapshot               | Expect 3 to 5 minutes                                 | What came in since the snapshot, up to a day            |
| A bigger volume                    | 3 to 10 seconds                                       | Nothing                                                 |

The first three were measured, on a small database. An instance that we terminated was replaced in 2 minutes, but AWS can take longer to notice one that breaks. The others are estimates. After an outage of more than a minute Hoofbeat doesn't blame jobs for runs that it couldn't have seen.

### Upgrade

Read the release's notes, then run `sudo hoofbeat upgrade 0.2.0`. It downloads the version, stops Hoofbeat, copies the data (at once: the volume shares the unchanged parts), and starts the new version, which changes the database if it has to. If that doesn't work, it goes back to the old version, and to the copy if the old version can't use the data any more.

It makes a new copy only when the version you have runs. Otherwise the last copy may be the only good one, so it stays, and `sudo hoofbeat rollback` goes back to that one.

If you find a problem later, `sudo hoofbeat rollback` starts the old version with the data as it is, and nothing is lost. Only when the old version refuses that data, because the upgrade changed the database, does the copy from before the upgrade come back. If the old version can't be downloaded, or doesn't start for another reason, the data stays as it is and the newer version keeps running.

Data that was replaced by the copy is never deleted. It is in `/data/hoofbeat/default.newer-` and a date. Delete that folder when you don't need it, because it takes space. Only one restart, upgrade or rollback runs at a time.

The version is kept on the volume, so a new instance runs the same one. The template's `Version` only counts for an empty volume.

### Replace the instance, and get system updates

A new instance starts from the latest Amazon Linux and the latest Caddy 2. So once a month:

```bash
aws ec2 terminate-instances --instance-ids <the instance>
```

The group starts another within minutes. This is also what to do with an instance that acts strangely. The data is on the volume.

### Move to a bigger size

```bash
aws cloudformation deploy --stack-name hoofbeat --template-file hoofbeat.yaml --capabilities CAPABILITY_IAM \
  --parameter-overrides InstanceType=t4g.medium
```

It keeps the other parameters. For more space use `VolumeSize=40` in the same way, then `sudo hoofbeat restart`. If you use a volume of your own (`VolumeId`), use `aws ec2 modify-volume --volume-id <volume> --size 40` instead. A volume can't get smaller.

### Restore a snapshot

AWS makes a snapshot each day at about 09:00 UTC, and keeps 14.

```bash
# 1. Choose a snapshot that is completed.
aws ec2 describe-snapshots --owner-ids self --filters Name=tag:hoofbeat,Values=hoofbeat \
  --query 'sort_by(Snapshots,&StartTime)[].[SnapshotId,StartTime,State]' --output text
# 2. Make a volume from it, in the same zone as the instance. Value is the name of the stack that
#    will use it. With another name, the volume gets no snapshots.
aws ec2 create-volume --snapshot-id <snapshot> --availability-zone us-east-1b --volume-type gp3 \
  --tag-specifications 'ResourceType=volume,Tags=[{Key=hoofbeat,Value=hoofbeat}]' --query VolumeId --output text
# 3. Use it.
aws cloudformation deploy --stack-name hoofbeat --template-file hoofbeat.yaml --capabilities CAPABILITY_IAM \
  --parameter-overrides VolumeId=<the new volume>
```

The old volume stays, so you can go back with `VolumeId=<the old volume>`. Don't make `VolumeId` empty instead: that makes a new, empty volume. Delete it when you are sure, as it costs money and gets snapshots too. After a restore, an alert that was open back then may be sent again.

**To practise,** make a second stack with another name, its own `/<name>/HOOFBEAT_TOKEN` and `VolumeId`. Give that volume the tag `hoofbeat` with the second stack's name. Before you make it, set `/<name>/HOOFBEAT_PAGE_CHANNELS` to `false`, because the channels of the Channels page are in the snapshot. Don't copy the Slack and email settings either. Otherwise it sends real alerts. Look at it with `sudo hoofbeat status`, then delete the stack and its volumes.

**If the zone is down,** do the same in another zone with the real settings, and point the domain at the new address.

**Why a snapshot of a running volume is enough:** AWS copies the volume as it was [at one moment, without what was only in memory](https://docs.aws.amazon.com/AWSEC2/latest/APIReference/API_CreateSnapshot.html). For the files that is the same as a power cut. Hoofbeat answers a request only after its data is written to the disk, and starts again from such a state without losing or doubling an event. Both files are on one volume, so they are from the same moment. This was tested: see below.

Snapshots are the way to back up on AWS. The commands in [the main README](../../README.md#back-up-and-restore) are for other servers, and don't work here. For a copy in another region, use `aws ec2 copy-snapshot`.

### Remove it

Turn off termination protection and delete the stack. The volumes, the snapshots and the parameters stay until you delete them yourself.

## Limits

- **One copy.** While the instance is replaced nothing is received, and the SDK gives up on a request after two tries of 2 seconds.
- **A snapshot is up to a day old.** If the volume itself is lost, so is what came in since.
- **Snapshots are in the same account and region.** They use the account's standard key, so sharing them with another account needs a key of your own.
- **Anyone who can read Parameter Store or open a shell** on the instance can read the secrets.
- **System updates** come only with a new instance.
- **A process that hangs** is restarted after about 3 minutes, or 6 when it had just started.

## What was tried

On AWS, in `us-east-2`, with version 0.2.0:

- The stack was ready in 6 minutes. Let's Encrypt gave the certificate at the second try, a minute later.
- A restart with a new setting, and commands through Systems Manager.
- The instance was terminated. 2 minutes later another one had the volume and the address, and answered. No job was missing.
- A snapshot, made by hand, was restored in a second stack. The jobs and the error were there.

Not tried on AWS yet: the daily snapshots, a shell with Session Manager, an upgrade, a rollback, a bigger instance or volume, another `VolumeId` in a stack that already runs, and an instance that breaks by itself.

Without an AWS account, with version 0.1.0, so with a fake `aws` command, a local disk image as the volume, and another container as the instance:

- The template's own setup script, from start to finish, with systemd, Docker, XFS and HTTPS from Caddy's own test authority.
- Settings, a wrong setting, restarts under load, an upgrade, an upgrade with a database change, a broken upgrade, both kinds of rollback, a version that doesn't exist, and Parameter Store being away.
- A restart, a rollback and an upgrade at once, and a rollback without the registry, with an old version that is broken, and cut off in the middle. An upgrade after a rollback or an upgrade that was cut off.
- A process that hangs, a session that is cut off during an upgrade, and a bigger volume.
- The disk copied while Hoofbeat was receiving, without a clean stop, and started on a new "instance": none of 11,220 accepted events was missing or doubled.
