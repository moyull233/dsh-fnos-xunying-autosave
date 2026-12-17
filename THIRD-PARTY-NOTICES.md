# Third-party notices

The fnOS WebSocket login and request-signing protocol adaptation is based on the publicly available
[`fnos-ts-client`](https://github.com/Timandes/fnos-ts-client) project by Timandes White, licensed under
the Apache License 2.0. No code from that project is vendored; the protocol facts are reimplemented in
`lib/fnos-ws.js`.

The Mediary Scout (巡影) Agent API and web search page are accessed over HTTP; the plugin does not
bundle Mediary Scout code. Mediary Scout is an open-source project by fancydirty:
<https://github.com/fancydirty/mediary-scout>.

The fnOS media Web API request-signing scheme was reconstructed from the fnOS Video web client served
by the NAS; it is not an official public API.
