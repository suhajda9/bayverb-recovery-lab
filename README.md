# BayVerb Recovery Lab

A working local missed-call recovery automation with synthetic customers. It processes webhook-shaped events, keeps service-request records and consent history, schedules one permitted follow-up, and records staff-confirmed appointments. The local transport captures all outputs in a simulated outbox. It does not use any paid account, service, API key, real customer number, or network delivery.

## Start the lab

From Terminal:

```sh
cd bayverb-recovery-lab
node server.mjs
```

Open [http://127.0.0.1:8378/](http://127.0.0.1:8378/) while the process is running. Stop the process with Control-C. Requires Node.js 24, with no dependencies to install. The server listens on the local computer only. It does not open a public endpoint.

The synthetic queue is saved to `.lab-data/state.json` between restarts. Use **Reset synthetic records** to clear lab data and simulated time. Do not enter real customer information. The app accepts only fictional (508) 555-01xx caller numbers and its fictional overflow number.

## Run the tests

```sh
node --test *.test.mjs
```

The integration test uses a separate local port (8379) and a temporary data directory. It shuts down its test server and deletes temporary test records. No external network access is needed.

## Try the synthetic demo

1. Select Maya and click **Simulate missed call**. The queue creates a callback alert. The customer receives no outbound SMS from a bare missed call.
2. Send the fictional caller's `SERVICE` message. Enter name, town and issue. The system asks permission for a single service reminder.
3. Send `REMIND YES` then select **Next reminder** to advance the clock. See the one follow-up in the outbox. A second clock advance does not generate another reminder.
4. Send a preferred appointment window and `CONFIRM YES`. Enter a staff-approved time in the selected queue record and click **Confirm appointment**. Only staff confirmation produces a confirmed visit. Use **Mark completed** once the synthetic visit is completed.
5. Use a different fictional number for the urgent, safety or STOP tests. Those scenarios hand off to staff or suppress automated texts. A START event removes the mock carrier block but does not restore past reminder permission.

Use the quick messages or the scenario buttons to run the same engine without typing every message. The simulated clock advances from actual elapsed time and can be accelerated in the lab. Reminder hours are configured as weekdays 7 a.m.–5 p.m. Eastern for this test; the customer's actual hours and holidays require approval.

## Architecture

- `workflow.mjs` is the transport-independent state machine. It processes events with supplied timestamps. The same logic is called by each test and by the live local server.
- `server.mjs` accepts Twilio-shaped form or JSON requests (simulated `CallSid`, `MessageSid`, `From`, `To`, `Body`, optional `OptOutType`). It saves each transition and simulated output together. Duplicate event SIDs do not create new outputs.
- `index.html`, `app.js`, and `style.css` is the dispatcher dashboard and local test interface. Neither the dashboard nor server connects to an external messaging, email, CRM or calendar service.
- `*.test.mjs` covers the state machine and HTTP transport, including a restart with saved data. Tests enforce fictional numbering at the HTTP boundary.

### Event interfaces

| URL | Payload |
|---|---|
| POST `/api/simulate/voice` | `CallSid`, `From`, `To` (fictional overflow: +15085550168) |
| POST `/api/simulate/sms` | `MessageSid`, `From`, `To`, `Body`, optional provider-style `OptOutType` |
| POST `/api/staff` | `leadId`, `action` (takeover, confirm, close, complete), approved `window` for confirmation |
| POST `/api/clock` | `action` (next, day) |
| GET `/api/state` | Current synthetic queue, simulated output, consent records, activity, and metrics |

The queue distinguishes unanswered calls, qualified routine inquiries, urgent and safety reviews, pending staff requests, confirmed visits and completed visits. Completed visits do not prove incremental revenue. A staff alert is always available for a missed call; a customer text is sent only during an inbound service exchange or with the relevant recorded permission. STOP revokes pending permissions. The safety keyword checks use conservative matching and staff review, and cannot diagnose emergencies. The workflow is designed for a single, bounded reminder rather than ongoing marketing. The lab's local outbox has simulated delivery status only.

## Twilio and Google Sheets connectors

The **Run connector test** control executes a separate signed, fake-only scenario through the actual provider request builders and workflow. It verifies Twilio message requests and a delivery callback, generates a mock workbook, and repeats the sync without duplicating sends or rows. The local queue remains unchanged. The five workbook tabs can be inspected in the dashboard. No credentials or actual provider accounts are required.

The connectors are provided for development and testing. Production deployments require authenticated endpoints, durable storage, approved consent and opt-out handling, access controls, and live-provider validation.


## Contributing

Bug reports, tests and improvements to the workflow or mock adapters are welcome. Use synthetic records only.
