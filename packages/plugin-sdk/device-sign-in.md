# Device sign-in

A source can support either role independently. The host renders both flows from the manifest and session capabilities.

## Requesting a session

Declare `deviceSignIn` and implement `beginDeviceSignIn(values, context)`. Return a short-lived challenge with a display code, an absolute expiry in milliseconds, a polling interval and a `poll(signal)` method. Keep exchange secrets inside that challenge. Return `undefined` while waiting and a source session only after confirmation for the requesting device. Release resources in `dispose`. Check cancellation after asynchronous operations and before exchanging a code or saving credentials.

## First use and offline instructions

Source manifests can declare an optional `serverProbe.info.setupComplete` response field name. Only a public, unambiguous product match with a literal boolean `false` suggests initial setup. Declare `connectionFlow` and implement `beginConnectionFlow` to handle the request. Recheck server identity and current setup state in the flow before making any change. An optional `progress` on a connection page carries up to eight translated `labels` and the zero-based `current` index. Subpages can share a milestone.

Use a descriptive `title` for the current task. The web and TV clients use the regular application header. They accept milestone data without drawing a step navigator. Put essential decisions, permissions and warnings in the description or fields. A translated `details` label and text can hold additional paths and settings for review.

To offer a short list of entry points, set `choiceButtons: true` on a page with one section and a single required `select`. Give it two to six enabled options with translated labels, each at most 128 characters. Leave out visibility conditions. The host submits only the chosen value with the current page revision. Use the subsequent page to review any changes before writing.

- Set `backChoice` to an existing option value to put that action in the header. Its label names the destination. The action must leave the page without committing changes.
- Optional `choiceHints` follow the exact option order. Use the SDK icon names and a short translated description. At most one option can be primary. Omit descriptions from primary and back actions, and keep the two actions distinct.
- For a form with inputs, set `formButtons: true` and start the only section with a required two-option select. Default to the first option for submission. The second option goes back. Set every other field's `visibleWhen` to the first option. Use `conditions` for additional visibility rules. The back action receives only its selection.
- For a password pair, use required single-line `secret` fields with `autocomplete: "new-password"`. Set the second field's `confirmSecret` to the first field's ID in the same section. Leave both defaults unset. The host checks both active fields before submitting. Verify the values again inside the plugin before a write.

Use optional `blocks` to structure the description. Each block contains a kind, text and optional label. Join a label and its text with one newline and join blocks with two newlines. The result must equal `description` so clients without formatting see the same information. A leading identity can appear in the dialog subtitle.

After verifying that the intended server is ready at the original address, a standalone flow can finish with `{ title, returnToSignIn: true }`. The host closes the flow and redisplays the existing sign-in form. This cannot change the address, authenticate the user or supply credentials. Initial pages and authenticated administration guides cannot request this transition.

For a running operation, return a status page with a translated refresh button in `submitLabel` and an integer `pollIntervalMs` between 1000 and 60000. Omit the schema and external link. Implement `poll(signal)` on the flow to read status without repeating a write. Both manual and automatic refresh use only this method. The host checks authorization and the page revision each time, schedules one request at a time and stops on dismissal. Returning a new page without the interval ends automatic refresh. Explain whether closing the page also stops the operation.

An optional guide topic `action` declares a translated `label` (key
`action.<topic-id>`). Reading a guide stays offline. A user can invoke its
action from an authenticated `declarativeAdmin` view. The host checks the
view revision, plugin, slot and login, then starts an isolated
`connectionFlow` with that slot's own address, device ID, read-only plugin
storage and the matching `guideTopic`. The manifest cannot supply an
endpoint. Never place credentials or session tokens in returned pages.

A source may also publish a static `connectionGuide` for readers who have no server address yet. The host can render this example offline.

An optional `details` object on the guide groups instructions for readers who want more detail. Its `from` value names a shared step that follows at least one introductory step in each topic. Provide a `label` of up to 128 characters and translate it with the key `details`. The client shows the introduction first. Expanding further steps or advancing to them on a TV stays offline.

```json
{
  "connectionGuide": {
    "title": "Prepare a server",
    "topics": [{ "id": "start", "title": "First connection", "steps": ["address"] }],
    "steps": {
      "address": { "text": "Find the server address on your local network.", "example": "http://host.example:8080" }
    },
    "i18n": { "de-DE": { "title": "Server vorbereiten", "topic.start": "Erste Verbindung", "step.address": "Suche die Serveradresse im lokalen Netzwerk." } }
  }
}
```

Declare up to 12 topics and 96 shared steps, with 1 to 24 different step IDs per topic. Use lowercase identifiers starting with a letter, followed by letters, digits or hyphens, up to 48 characters total. Give every step a topic. Titles have a 160-character limit and step text has a 1,200-character limit. Each optional example is one printable ASCII line of up to 1,024 characters. It is selectable text and may be copied on explicit request. The host never evaluates it or follows links. Examples are shared across translations. Use only public sample data. The guide receives no form values, storage or network access.

## External connection steps

On a final `connectionFlow` page, a source can return `{ title, description, externalUrl }` to direct the user to a recovery portal or another service. Explain why the user might want to visit it. Omit the schema and submit label on that page.

The host displays the complete address and requires explicit user action before opening it. Use an absolute HTTPS URL of at most 4096 characters without credentials, control characters or spaces. A locally generated QR code is available for addresses up to 2048 characters. Do not include passwords, API keys or saved sessions in a URL. The host closes the flow and releases its temporary storage before showing the final page.

## Approving another screen

Declare `approveDeviceSignIn` and expose `approveDeviceSignIn(code, signal)` on eligible user sessions. The optional manifest property `deviceApproval` defines the input format.

```json
{
  "sourceCapabilities": ["playback", "approveDeviceSignIn"],
  "deviceApproval": { "input": "text", "length": 8, "ignoreWhitespace": false }
}
```

`input` accepts `text` or `numeric` (ASCII digits). With no rule, the host accepts text. The host trims the code, or removes all whitespace when requested. It preserves case and leading zeros. Input is limited to 256 UTF-16 code units before normalization and 1 to 64 Unicode code points afterwards. An optional `length` requires an exact number of code points. Control characters are rejected.

The host serializes approvals per account and aborts pending requests on lock or disconnection. Forward the signal to the transport. Resolve only on explicit approval and report `invalid-device-code` when the service rejects the code. A cancelled request may already have reached the server. Never retry an approval automatically or record the code in logs.
