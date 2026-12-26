# Device sign-in

A source can support either role independently. The host renders both flows from the manifest and session capabilities.

## Requesting a session

Declare `deviceSignIn` and implement `beginDeviceSignIn(values, context)`. Return a short-lived challenge with a display code, an absolute expiry in milliseconds, a polling interval and a `poll(signal)` method. Keep exchange secrets inside that challenge. Return `undefined` while waiting and a source session only after confirmation for the requesting device. Release resources in `dispose`. Check cancellation after asynchronous operations and before exchanging a code or saving credentials.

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
