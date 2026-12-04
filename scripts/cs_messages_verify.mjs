// node scripts/cs_messages_verify.mjs — 고객CS 문자 문구·번호 규칙 확인
import assert from "node:assert/strict";
import * as cs from "../lib/cs-messages.mjs";

const order = cs.orderFromRequest({ orderNo: "20261204-0000123", brandName: "패디펫", customerName: "홍길동", status: "paid",
  lineItems: [{ itemName: "후르타 몬순 코트", optionName: "루비/23", quantity: 1, unitSalePrice: 151000, totalSaleAmount: 151000 },
    { itemName: "맥아담스 치킨", optionName: "", quantity: 2, unitSalePrice: 69000, totalSaleAmount: 138000 }] });
assert.equal(order.paid, true);
let vars = cs.buildVars(order, [order.items[0]]);
assert.equal(vars.상품, "후르타 몬순 코트(루비/23)");
assert.equal(vars.환불금액, "151,000");
vars = cs.buildVars(order, order.items);
assert.equal(vars.상품, "후르타 몬순 코트(루비/23) 외 1건");
assert.match(vars.상품목록, /맥아담스 치킨 ×2/);
const t = cs.DEFAULT_CS_TEMPLATES.find((x) => x.id === "delay");
const text = cs.fillCsTemplate(t.text, vars);
assert.deepEqual(cs.unfilled(text), ["예상출고일", "고객센터"].filter((k) => !vars[k]));
assert.equal(cs.maskPhone("010-1234-5678"), "010-****-5678");
assert.ok(cs.isMobile("01012345678"));
assert.ok(!cs.isMobile("0212345678"));
assert.equal(cs.smsType("짧은 문자"), "SMS");
assert.equal(cs.smsType("가".repeat(46)), "LMS");
const c24 = cs.orderFromCafe24({ order_id: "20261204-0000999", billing_name: "김철수", paid: "F", items: [{ order_item_code: "X-01", product_name: "A", option_value: "M", quantity: 2, product_price: "1000.00", option_price: "500.00", supplier_id: "S00000DA" }] }, () => "패디펫");
assert.deepEqual([c24.brandName, c24.paid, c24.items[0].amount], ["패디펫", false, 3000]);
console.log("cs_messages_verify OK");
