# Third-party notices

## aquamedic-local

`lib/protocol.js` is a JavaScript port of `custom_components/aquamedic_local/protocol.py`,
`lib/client.js` follows the session flow of `custom_components/aquamedic_local/client.py`, and the
test vectors in `lib/protocol.test.js` come from `tests/test_protocol.py` of
[aquamedic-local](https://github.com/patrickk88/aquamedic-local), used under the MIT License:

```
MIT License

Copyright (c) 2026 patrickk88

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
SOFTWARE.
```

## Acknowledgements (no code copied)

- [node-ph803w](https://github.com/Apollon77/node-ph803w) by Ingo Fischer (MIT): description of the
  Gizwits LAN protocol (`PROTOCOL.md`), used as background.
- [ha-aquamedic-component](https://github.com/Elwinmage/ha-aquamedic-component) (MIT): cloud variant
  with the same datapoints, used for comparison.
