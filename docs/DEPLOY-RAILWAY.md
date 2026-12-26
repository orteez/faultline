# Deploying on Railway

Three services from this repository. For solo play against the AI, the first one is enough.

| Service  | Root directory | Variables that pick the build                  | Public port | Health check |
| -------- | -------------- | ---------------------------------------------- | ----------- | ------------ |
| `client` | `/`            | `RAILWAY_DOCKERFILE_PATH=apps/client/Dockerfile` | 8080        | `/`          |
| `relay`  | `/server`      | none (`CMD=relay` is the default)              | 8080        | `/healthz`   |
| `api`    | `/server`      | `CMD=api`                                      | 8081        | `/healthz`   |

Set `PORT` on each service to its port, and give each a public domain that targets it.

## Keys

Make them on your own machine. Do not commit them or paste them into a chat.

```sh
openssl rand -base64 32   # API_TOKEN_SECRET
openssl rand -base64 32   # FAULTLINE_SERVICE_TOKEN (the same value on api and relay)

# Ticket key pair: the api signs with the private half, the relay checks with the public half.
openssl genpkey -algorithm ed25519 -out ticket.pem
openssl pkey -in ticket.pem -outform DER | tail -c 32 | base64           # API_TICKET_PRIVATE_KEY
openssl pkey -in ticket.pem -pubout -outform DER | tail -c 32 | base64   # RELAY_TICKET_PUBLIC_KEYS
rm ticket.pem
```

## Variables

Replace `client`, `relay` and `api` in `${{...}}` with your service names.

**client** (read while building, so redeploy after a change)

```
PORT=8080
VITE_API_URL=https://${{api.RAILWAY_PUBLIC_DOMAIN}}
VITE_RELAY_URL=wss://${{relay.RAILWAY_PUBLIC_DOMAIN}}/ws
```

**api**, with a volume mounted at `/data`

```
PORT=8081
CMD=api
RAILWAY_RUN_UID=0
API_DATA_DIR=/data
API_TOKEN_SECRET=...
API_TICKET_PRIVATE_KEY=...
FAULTLINE_SERVICE_TOKEN=...
RELAY_PUBLIC_URL=wss://${{relay.RAILWAY_PUBLIC_DOMAIN}}/ws
API_CORS_ORIGIN=https://${{client.RAILWAY_PUBLIC_DOMAIN}}
API_TRUSTED_PROXIES=100.0.0.0/8
```

**relay**, with a volume mounted at `/data`

```
PORT=8080
RAILWAY_RUN_UID=0
RELAY_TICKET_PUBLIC_KEYS=...
FAULTLINE_SERVICE_TOKEN=...
RELAY_API_URL=http://${{api.RAILWAY_PRIVATE_DOMAIN}}:8081
RELAY_ORIGINS=${{client.RAILWAY_PUBLIC_DOMAIN}}
```

## Which version is running

The corner badge in a match shows the version and commit, and `https://<client domain>/version.json` returns both.
The number is `version` in `apps/client/package.json`; `pnpm version-packages` raises it from the changesets.

## Things to know

- **Run one relay.** Matches live in its memory. Redeploying it can end matches in progress.
- **Never set `FAULTLINE_DEV_INSECURE`** on a public server: it lets anyone join any match.
- `RAILWAY_RUN_UID=0` is needed because Railway mounts volumes as root and the images run as another user.
- `API_TRUSTED_PROXIES` makes rate limits count each visitor, not Railway's proxy. The range comes from a Railway staff
  answer, not the documentation: check it after the first deploy.
