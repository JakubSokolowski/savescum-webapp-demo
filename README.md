# savescum-webapp-demo

A small payments web app for trying [Savescum](https://savescum.staza.dev), a deterministic simulation platform. Savescum runs the app's Docker Compose services inside virtual machines whose every instruction can be replayed. It forks the run at many points, injects faults such as process crashes, and records each broken rule as a defect you can replay bit for bit.

The app has five planted bugs. Savescum should find them.

## Services

- `db`: PostgreSQL 17 with the `ledgerpay` schema from `db/init.sql`.
- `web`: a Bun HTTP API on port 3000 for accounts, transfers, and payouts.
- `driver`: the workload. It sends concurrent requests to `web` and checks invariants, the rules that must always hold, such as "money is never created or lost". It carries the `savescum.role: driver` label, so Savescum treats it as the test driver and does not inject faults into it.

## Instrumentation

`web` and `driver` use the `@savescum/sdk` package. It reports what the program did and supplies random numbers the explorer controls. The SDK is not on npm yet, so `vendor/savescum-sdk-0.1.0.tgz` holds the package built with `npm pack`, and each service installs it from there:

```json
"dependencies": { "@savescum/sdk": "file:../vendor/savescum-sdk-0.1.0.tgz" }
```

## Run it on Savescum

1. Sign in to Savescum and create an organization.
2. Add a project with repository URL `https://github.com/JakubSokolowski/savescum-webapp-demo`, branch `main`, and Compose file `docker-compose.yml`.
3. Start a simulation run. Defects appear as the explorer finds them, and each one can be replayed.

## Run it locally

```sh
docker compose up --build
```

Outside Savescum, the SDK calls do nothing, and the app runs as an ordinary Compose project.
