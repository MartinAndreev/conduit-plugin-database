# Drivers

Each file is a library with everything it needs, made with esbuild 0.28.2 in an empty folder. Nothing in them was changed by
hand. The licenses of all parts are in the file next to each one. SQLite is a part of Node.js, and Redis has a small client
in `databases/redis-client.mjs`.

| File | Library | Licenses | Made on |
|---|---|---|---|
| `pg.cjs` | [pg](https://github.com/brianc/node-postgres) 8.23.1, pg-cursor 2.22.1 | `pg.LICENSES.txt` | 2026-12-28 |
| `mysql2.cjs` | [mysql2](https://github.com/sidorares/node-mysql2) 3.27.0 | `mysql2.LICENSES.txt` | 2026-12-30 |
| `mongodb.cjs` | [mongodb](https://github.com/mongodb/node-mongodb-native) 7.10.1 | `mongodb.LICENSES.txt` | 2026-12-30 |

```sh
npm install pg@8.23.1 pg-cursor@2.22.1 esbuild@0.28.2
echo "exports.Client = require('pg/lib/client'); exports.Cursor = require('pg-cursor');" |
  npx esbuild --bundle --platform=node --target=node22 --external:pg-cloudflare --outfile=pg.cjs

npm install mysql2@3.27.0 esbuild@0.28.2
echo "exports.createConnection = require('mysql2').createConnection;" |
  npx esbuild --bundle --platform=node --target=node22 --outfile=mysql2.cjs

npm install mongodb@7.10.1 esbuild@0.28.2
echo "const { MongoClient, MongoError, BSON } = require('mongodb'); Object.assign(exports, { MongoClient, MongoError, BSON });" |
  npx esbuild --bundle --platform=node --target=node22 --outfile=mongodb.cjs
```

mongodb 8 needs Node.js 22.24, and Conduit users can have 22.16. The optional packages of mongodb (kerberos, zstd, snappy, AWS,
encryption of fields) are not a part of the file.

The versions of all parts are in the license files. When you update a driver, make its license file new too, and run all tests.
