# One-command deployment on a Lightsail VM

This is the first single-VM deployment path for Tomato Live. It runs the API,
worker, PostgreSQL, location Redis, queue Redis, and Caddy on one Ubuntu
Lightsail instance. **No DNS name is required**; the API is accessed by the
Lightsail static IPv4 over HTTP.

## Before running the script

The script automates Git checkout, Docker installation, secret creation, image
build, migrations, startup, and local health checking. AWS must still provide
the VM and public network access:

1. Create an Amazon Lightsail instance with Ubuntu 24.04 LTS (Ubuntu 22.04 is
   also supported). Choose at least 4 GB RAM as a starting point; this is not a
   measured capacity guarantee.
2. Attach a **static IPv4** address to the instance.
3. In Lightsail networking, allow inbound TCP **22** from your admin IP and
   inbound TCP **80** from the clients that need the API. Do not open 3000,
   5432, 6379, or 6380. Caddy is the only service publishing a port.
4. No DNS record or TLS certificate is configured by this static-IP setup.
5. Connect through the Lightsail browser SSH terminal or SSH:

   ```bash
   ssh -i /path/to/lightsail-key.pem ubuntu@YOUR_STATIC_IP
   ```

> **HTTP warning:** `http://STATIC-IP` is not encrypted. Bearer tokens,
> passwords, and payment webhook signatures can be observed or modified on the
> network. Use this setup only for a controlled test or behind a trusted,
> private network. Do not use it for real customer/payment traffic. For public
> production traffic, add a DNS name and trusted HTTPS before exposing it.

## Run deployment once

Inspect the script in the repository before running it. Then run this command
on the fresh VM:

```bash
curl -fsSL \
  https://raw.githubusercontent.com/abhaysharma1/Tomato-Live/main/scripts/deploy-lightsail.sh \
  | sudo bash
```

The script:

1. Confirms the host is Ubuntu.
2. Installs Git if necessary, clones the `main` branch into `/opt/tomato-live`,
   and re-executes the checked-out script.
3. Installs Docker Engine and the Compose plugin from Docker's official Ubuntu
   apt repository when they are not already present.
4. Generates database, JWT, and webhook secrets and writes
   `/opt/tomato-live/.env.production` with mode `600`, unless that file already
   exists. It does not print the secrets or overwrite an existing env file.
5. Validates the production Compose configuration, builds the app image, and
   starts PostgreSQL, both Redis services, the migration job, API, worker, and
   Caddy.
6. Waits for API health and checks the local HTTP ingress.
7. Optionally asks for the static IPv4 so it can print ready-to-use URLs.

If `/opt/tomato-live` already exists, the script stops rather than overwriting
it. Review the existing checkout and rerun
`sudo bash /opt/tomato-live/scripts/deploy-lightsail.sh`.

The script does not change Lightsail firewall rules, create/attach the static
IP, or upgrade Ubuntu packages. Make those AWS/host decisions first.
Evaluation endpoints remain disabled.

## Use and verify the deployment

Open these URLs from a machine allowed by the Lightsail firewall (replace the
placeholder with the static IPv4):

```text
http://YOUR_STATIC_IP/health
http://YOUR_STATIC_IP/ready
http://YOUR_STATIC_IP/docs
http://YOUR_STATIC_IP/docs/openapi.json
```

`/health` is liveness; `/ready` checks PostgreSQL and location Redis. The
script's local HTTP check does not prove that an outside client can reach the
VM. If an external request fails, verify the static IP attachment, Lightsail
port 80 rule, and any host firewall.

To inspect runtime status and logs:

```bash
cd /opt/tomato-live
sudo docker compose --env-file .env.production \
  -f compose.production.yml ps
sudo docker compose --env-file .env.production \
  -f compose.production.yml logs --tail=100 migrate api worker caddy
```

For a later reviewed code update, fetch/review the intended Git commit, back up
the database, and run:

```bash
cd /opt/tomato-live
sudo git pull --ff-only
sudo docker compose --env-file .env.production \
  -f compose.production.yml up -d --build
```

Only use `git pull` when the checkout has no local changes. The migration
service runs before the API/worker and uses forward-only migrations; reverting
application code does not reverse a database migration. Never run
`docker compose down -v` on this deployment because it deletes persistent
volumes.

## Secrets and payment webhook

The script generates strong random database, JWT, and payment-webhook secrets.
The payment sender must be configured with the same webhook secret from
`.env.production`. Read it only over a trusted SSH session and do not paste it
into chat, source control, terminal recordings, or logs. `NVIDIA_API_KEY` is
empty by default; without it, the support endpoint uses deterministic fallback
answers.

`ENABLE_EVAL_ENDPOINTS=false` is set by the script and is required for
production-mode configuration. If evaluator actors are needed, use a separate
isolated evaluation deployment and follow its specific secret handling
requirements.

## Operations and limitations

- PostgreSQL and Redis use persistent Docker volumes, but volumes are not
  backups. Configure encrypted off-VM PostgreSQL backups and test restoration.
- Monitor disk, memory, CPU, container health, and backup success. This Compose
  stack does not include an observability platform.
- One VM is a single point of failure with no automatic failover. A 4 GB plan
  is only a starting point; it does not demonstrate the brief's 50,000
  orders/day context or any dispatch/load target.
- The API, worker, and data services share one VM/network and are all affected
  by host compromise or failure.
- This deployment path does not publish a repository, run the evaluator, or
  claim that the static-IP endpoint has been externally verified.
