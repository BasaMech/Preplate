'use strict';
/** Rebuild the sample term from scratch: node scripts/reseed.js  (wipes tokens + recorded services) */
const fs = require('fs');
const D = require('../src/data');
const today = new Date().toISOString().slice(0, 10);
const db = D.freshDB(today);
D.save(db);
console.log(`Reseeded ${db.history.length} meal services, ${db.students.length} students, ${db.orders.length} sample pre-orders.`);
console.log(`Written to ${D.DB_FILE}`);
