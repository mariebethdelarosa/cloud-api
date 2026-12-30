# cloud-api
Part of the SkateShop system.

1. Copy `.env.example` to `.env` and fill it in.
2. `npm install`
3. `npm start`

Cloud API needs the tables in the main project database/cloud-database.sql and the env values DATABASE_URL and CA_CERT.
Routes: GET /api/products, POST /api/store-checkout, POST /api/sync-sales, GET /api/sync-inventory, POST /api/restock, DELETE /api/products/:id
