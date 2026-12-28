# pg.cjs

[pg](https://github.com/brianc/node-postgres) 8.23.1 and pg-cursor 2.22.1 with everything they need, in one file.
Licenses: MIT and ISC, see `pg.LICENSES.txt`. Made on 2026-12-28 in an empty folder:

```sh
npm install pg@8.23.1 pg-cursor@2.22.1 esbuild@0.28.2
echo "exports.Client = require('pg/lib/client'); exports.Cursor = require('pg-cursor');" |
  npx esbuild --bundle --platform=node --target=node22 --external:pg-cloudflare --outfile=pg.cjs
```
