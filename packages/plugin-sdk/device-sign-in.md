# Device sign-in

A source can support either role independently. The host renders both flows from the manifest and session capabilities.

## Requesting a session

Declare `deviceSignIn` and implement `beginDeviceSignIn(values, context)`. Return a short-lived challenge with a display code, an absolute expiry in milliseconds, a polling interval and a `poll(signal)` method. Keep exchange secrets inside that challenge. Return `undefined` while waiting and a source session only after confirmation for the requesting device. Release resources in `dispose`. Check cancellation after asynchronous operations and before exchanging a code or saving credentials.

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
