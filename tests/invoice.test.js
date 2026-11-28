var test = require('node:test');
var assert = require('node:assert/strict');
var pricing = require('../lib/pricing');
var invoice = require('../lib/invoice');
var coupons = require('../lib/coupons');
var tax = require('../lib/tax');
var orders = require('../lib/orders');
var reports = require('../lib/reports');

// Run with node --test. All fixtures are created in memory. Do not import
// server.js, routers, or store.js: these tests need neither Express nor disk data.
// CURRENT BEHAVIOUR identifies existing discrepancies, not desired fixes.
function item(price, hsn, extra) {
  return Object.assign({ id: 1, sku: 'TEST-1', name: 'Test item',
    price: price, qty: 1, hsn: hsn }, extra);
}

function billedOrder(items, code) {
  var totals = pricing.computeTotals(items, code);
  return orders.add({ nextOrderId: 1, orders: [] }, {
    date: '01/01/2022', items: items, coupon: code || '',
    subtotal: totals.subtotal, discount: totals.discount,
    tax: totals.tax, total: totals.total
  });
}

function figures(result) {
  return [result.subtotal, result.discount, result.tax,
    result.cgst, result.sgst, result.total];
}

test('Invoice total and GST breakdown match the billed SAVE10 rice order', function () {
  var order = billedOrder([item(640, '1006')], 'SAVE10');
  var result = invoice.computeInvoiceFigures(order);
  assert.deepEqual(figures(result), [640, 64, 28.8, 14.4, 14.4, 604.8]);
  assert.deepEqual(result.rows.map(function (row) {
    return [row.gstPercent, row.lineTax];
  }), [[5, 28.8]]);
  var html = invoice.render(order);
  assert.match(html, /Invoice Total<\/td><td class="r">₹604\.80/);
  assert.match(html, /CGST \+ SGST \(Total GST\)<\/td><td class="r">₹28\.80/);
  assert.doesNotMatch(html, /Accountant Reconciliation Notice:/);
});

test('Checkout and invoice agree for an undiscounted 18% item', function () {
  var order = billedOrder([item(100, '0902')]);
  assert.deepEqual(figures(pricing.computeTotals(order.items, '')),
    [100, 0, 18, 9, 9, 118]);
  assert.deepEqual(figures(invoice.computeInvoiceFigures(order)),
    [100, 0, 18, 9, 9, 118]);
  assert.doesNotMatch(invoice.render(order), /Accountant Reconciliation Notice:/);
});

test('Checkout allocates SAVE10 across mixed HSN slabs before tax', function () {
  var result = pricing.computeTotals([
    item(100, '1006'), item(200, '0405', { id: 2 }),
    item(300, '0902', { id: 3 })
  ], 'SAVE10');
  assert.deepEqual(figures(result), [600, 60, 74.7, 37.35, 37.35, 614.7]);
  assert.equal(result.taxable, 540);
  assert.deepEqual(result.lines.map(function (line) {
    return [line.gstPercent, line.discount, line.taxable, line.tax, line.net];
  }), [[5, 10, 90, 4.5, 94.5], [12, 20, 180, 21.6, 201.6],
    [18, 30, 270, 48.6, 318.6]]);
});

test('Invoice uses HSN slabs for each line', function () {
  var order = billedOrder([item(100, '1006'), item(100, '0405', { id: 2 })]);
  assert.equal(order.tax, 17);
  assert.equal(order.total, 217);
  var result = invoice.computeInvoiceFigures(order);
  assert.deepEqual(figures(result), [200, 0, 17, 8.5, 8.5, 217]);
  assert.deepEqual(result.rows.map(function (row) { return row.gstPercent; }), [5, 12]);
});

test('Percent coupon preserves both billed total and GST in the invoice', function () {
  var order = billedOrder([item(1000, '0902')], 'SAVE10');
  assert.deepEqual([order.discount, order.tax, order.total], [100, 162, 1062]);
  assert.deepEqual(figures(invoice.computeInvoiceFigures(order)),
    [1000, 100, 162, 81, 81, 1062]);
  assert.doesNotMatch(invoice.render(order), /Accountant Reconciliation Notice:/);
  var result = reports.getGstReconciliation({ orders: [order] });
  assert.equal(result.mismatchCount, 0);
  assert.equal(result.totalDelta, 0);
  assert.equal(result.rows[0].matched, true);
  assert.equal(result.rows[0].delta, 0);
});

test('Invoice respects SAVE10 cap and discounts before tax', function () {
  var order = billedOrder([item(2000, '0902')], 'SAVE10');
  assert.deepEqual([order.discount, order.tax, order.total], [150, 333, 2183]);
  assert.deepEqual(figures(invoice.computeInvoiceFigures(order)),
    [2000, 150, 333, 166.5, 166.5, 2183]);
});

test('Flat coupon reduces invoice taxable value', function () {
  var order = billedOrder([item(400, '0902')], 'FLAT50');
  assert.deepEqual([order.discount, order.tax, order.total], [50, 63, 413]);
  assert.deepEqual(figures(invoice.computeInvoiceFigures(order)),
    [400, 50, 63, 31.5, 31.5, 413]);
});

test('Invoice ignores inactive coupons just as checkout calculation does', function () {
  assert.deepEqual(coupons.validate('DIWALI20', 1000),
    { valid: false, error: 'Coupon DIWALI20 has expired' });
  // Synthetic historical input; the POST route would reject this coupon today.
  var order = billedOrder([item(1000, '0902')], 'DIWALI20');
  assert.deepEqual([order.discount, order.tax, order.total], [0, 180, 1180]);
  assert.deepEqual(figures(invoice.computeInvoiceFigures(order)),
    [1000, 0, 180, 90, 90, 1180]);
});

test('Invoice respects coupon minimum spend instead of producing a negative total', function () {
  assert.deepEqual(coupons.validate('FLAT50', 20), {
    valid: false, error: 'Coupon FLAT50 requires a minimum order subtotal of ₹300'
  });
  // Another historical/synthetic input, not a claim that POST accepts it.
  var order = billedOrder([item(20, '0902')], 'FLAT50');
  assert.equal(order.discount, 0);
  assert.equal(order.total, 23.6);
  assert.deepEqual(figures(invoice.computeInvoiceFigures(order)),
    [20, 0, 3.6, 1.8, 1.8, 23.6]);
});

test('Invoice and checkout both normalize coupon text', function () {
  assert.equal(coupons.normalizeCode(' save10 '), 'SAVE10');
  assert.equal(coupons.validate(' save10 ', 1000).valid, true);
  var order = billedOrder([item(1000, '0902')], ' save10 ');
  assert.equal(order.total, 1062);
  assert.deepEqual(figures(invoice.computeInvoiceFigures(order)),
    [1000, 100, 162, 81, 81, 1062]);
});

test('Unknown coupon is rejected by validation and ignored by both calculators', function () {
  assert.deepEqual(coupons.validate('NOT-A-COUPON', 100),
    { valid: false, error: 'Invalid coupon code: NOT-A-COUPON' });
  var order = billedOrder([item(100, '0902')], 'NOT-A-COUPON');
  assert.equal(order.total, 118);
  assert.deepEqual(figures(invoice.computeInvoiceFigures(order)), [100, 0, 18, 9, 9, 118]);
});

test('Invoice and checkout agree on percentage, decimal and zero explicit GST rates', function () {
  [
    { rate: 5, checkout: [5, 105], invoice: [5, 2.5, 2.5, 105] },
    { rate: 0.05, checkout: [5, 105], invoice: [5, 2.5, 2.5, 105] },
    { rate: 0, checkout: [0, 100], invoice: [0, 0, 0, 100] }
  ].forEach(function (example) {
    // Explicit rates are module inputs; the creation route does not copy gstRate.
    var order = billedOrder([item(100, '0902', { gstRate: example.rate })]);
    var result = invoice.computeInvoiceFigures(order);
    assert.deepEqual([order.tax, order.total], example.checkout);
    assert.deepEqual([result.tax, result.cgst, result.sgst, result.total], example.invoice);
  });
});

test('CURRENT BEHAVIOUR: HSN lookup is exact, despite the prefix-mapping comment', function () {
  assert.equal(tax.getRateForItem({ hsn: '1006' }), 0.05);
  assert.equal(tax.getRateForItem({ hsn: '100630' }), 0.18);
  assert.equal(tax.getRateForItem({ hsn: 'unknown' }), 0.18);
  assert.equal(tax.getRateForItem({}), 0.18);
});

test('Invoice uses checkout per-line rounding for GST and its split', function () {
  var order = billedOrder([item(0.03, '0902'), item(0.03, '0902', { id: 2 })]);
  assert.deepEqual([order.subtotal, order.tax, order.total], [0.06, 0.02, 0.08]);
  var result = invoice.computeInvoiceFigures(order);
  assert.deepEqual(figures(result), [0.06, 0, 0.02, 0.01, 0.01, 0.08]);
  assert.deepEqual(result.rows.map(function (row) { return row.lineTax; }), [0.01, 0.01]);
});

test('GST splitting puts the odd paisa in CGST', function () {
  assert.deepEqual(tax.splitCgstSgst(0.05), { cgst: 0.03, sgst: 0.02 });
});

test('CURRENT BEHAVIOUR: invoice recomputes amounts instead of using stored billing figures', function () {
  var order = billedOrder([item(640, '1006')], 'SAVE10');
  assert.deepEqual([order.subtotal, order.discount, order.tax, order.total],
    [640, 64, 28.8, 604.8]);
  var before = JSON.stringify(order);
  assert.deepEqual(figures(invoice.computeInvoiceFigures(order)),
    [640, 64, 28.8, 14.4, 14.4, 604.8]);
  var html = invoice.render(order);
  assert.match(html, /Invoice Total<\/td><td class="r">₹604\.80/);
  assert.match(html, /CGST \+ SGST \(Total GST\)<\/td><td class="r">₹28\.80/);
  assert.doesNotMatch(html, /Accountant Reconciliation Notice:/);
  assert.equal(JSON.stringify(order), before);
  // Changing only stored figures does not affect the invoice calculation.
  var altered = Object.assign({}, order, { subtotal: 1, discount: 2, tax: 3, total: 4 });
  assert.deepEqual(invoice.computeInvoiceFigures(altered), invoice.computeInvoiceFigures(order));
  assert.match(invoice.render(altered), /Order Ledger recorded total \(₹4\.00\) by \+₹600\.80/);
});

test('Reconciliation skips cancelled orders, includes pending, and sums absolute total deltas', function () {
  // Deliberately inconsistent historical totals keep testing report diagnostics
  // independently of the calculator bug that has now been fixed.
  var higher = billedOrder([item(100, '1006')]);
  higher.total = 92; // 105 invoiced: +13
  var lower = billedOrder([item(2000, '0902')], 'SAVE10');
  lower.total = 2242; // 2183 invoiced: -59
  lower.id = 2;
  lower.status = 'pending';
  var cancelled = Object.assign({}, higher, { id: 3, status: 'cancelled' });
  var matching = billedOrder([item(100, '0902')]);
  matching.id = 4;
  var result = reports.getGstReconciliation({ orders: [higher, lower, cancelled, matching] });
  assert.equal(result.totalChecked, 3);
  assert.equal(result.mismatchCount, 2);
  assert.equal(result.totalDelta, 72);
  assert.deepEqual(result.rows.map(function (row) {
    return [row.orderId, row.ledgerTax, row.invoiceTax, row.delta, row.matched];
  }), [[1, 5, 5, 13, false], [2, 333, 333, -59, false], [4, 18, 18, 0, true]]);
});

test('CURRENT BEHAVIOUR: tax-only historical mismatch is flagged by reports but not HTML', function () {
  var order = billedOrder([item(1000, '0902')], 'SAVE10');
  order.tax = 180;
  var result = reports.getGstReconciliation({ orders: [order] });
  assert.equal(result.mismatchCount, 1);
  assert.equal(result.totalDelta, 0);
  assert.equal(result.rows[0].matched, false);
  assert.equal(result.rows[0].ledgerTax, 180);
  assert.equal(result.rows[0].invoiceTax, 162);
  assert.doesNotMatch(invoice.render(order), /Accountant Reconciliation Notice:/);
});

test('Mixed-rate invoice keeps line identity and checkout GST allocation', function () {
  var order = billedOrder([
    item(100, '1006', { qty: 2 }),
    item(300, '0405', { id: 2, sku: 'TEST-2', name: 'Second item' }),
    item(500, '0902', { id: 3, sku: 'TEST-3', name: 'Third item' })
  ], 'SAVE10');
  var result = invoice.computeInvoiceFigures(order);
  assert.deepEqual(figures(result), [1000, 100, 122.4, 61.2, 61.2, 1022.4]);
  assert.deepEqual(result.rows, [
    { name: 'Test item', sku: 'TEST-1', hsn: '1006', qty: 2, price: 100,
      gstPercent: 5, line: 200, lineTax: 9 },
    { name: 'Second item', sku: 'TEST-2', hsn: '0405', qty: 1, price: 300,
      gstPercent: 12, line: 300, lineTax: 32.4 },
    { name: 'Third item', sku: 'TEST-3', hsn: '0902', qty: 1, price: 500,
      gstPercent: 18, line: 500, lineTax: 81 }
  ]);
});

test('Empty calculators and reconciliation return zero amounts', function () {
  assert.deepEqual(figures(pricing.computeTotals([], '')), [0, 0, 0, 0, 0, 0]);
  assert.deepEqual(figures(invoice.computeInvoiceFigures({ items: [] })), [0, 0, 0, 0, 0, 0]);
  assert.deepEqual(reports.getGstReconciliation({ orders: [] }),
    { totalChecked: 0, mismatchCount: 0, totalDelta: 0, rows: [] });
});
