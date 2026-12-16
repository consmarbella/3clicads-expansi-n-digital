import { test } from "node:test";
import assert from "node:assert/strict";
import { discoverAdvertisers, resolveAdvertiserCurrency } from "../server.js";

test("direct and managed accounts keep their own destination and currency", async t => {
  const ids = ["1111111111","2222222222","3333333333","4444444444"];
  const [direct, manager, child, other] = ids;
  const roots = [direct,manager,other].map(id => "customers/"+id);
  t.mock.method(globalThis,"fetch",async (url:string, init:any) => {
    if (url.endsWith("listAccessibleCustomers")) return Response.json({resourceNames:roots});
    const id = url.split("/").at(-2);
    const query = JSON.parse(init.body).query;
    if (query.includes("currency_code")) {
      if (id === direct && !init.headers["login-customer-id"]) return Response.json({results:[{customer:{currencyCode:"USD"}}]});
      if (id === child && init.headers["login-customer-id"] === manager) return Response.json({results:[{customer:{currencyCode:"CLP"}}]});
      return Response.json({error:{}},{status:403});
    }
    const rows = id === direct ? [{id:direct}] : id === manager ? [{id:manager,manager:true},{id:child},{id:direct}] : [{id:other,manager:true}];
    return Response.json({results:rows.map(customerClient=>({customerClient}))});
  });
  const accounts = await discoverAdvertisers(roots,{});
  assert.deepEqual([...accounts.keys()].sort(),[direct,child]);
  const headers:Record<string,string> = {};
  assert.equal((await resolveAdvertiserCurrency(child,headers)).currencyCode,"CLP");
  assert.equal(headers["login-customer-id"],manager);
  const next = {};
  assert.equal((await resolveAdvertiserCurrency(direct,next)).currencyCode,"USD");
  assert.deepEqual(next,{});
  assert.equal((await resolveAdvertiserCurrency("9999999999",{})).viaFallback,true);
});
