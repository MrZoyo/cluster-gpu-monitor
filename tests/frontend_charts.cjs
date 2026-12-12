"use strict";

// Inspect the chart options produced by the real code. The browser suite covers ECharts itself.
const assert = require("node:assert/strict");
const { loadModule } = require("./frontend_scripts.cjs");
const context = {
  document: { body: {} },
  getComputedStyle: () => ({ getPropertyValue: name => name === "--mono" ? "TestMono" : "" }),
  echarts: { init: () => ({ setOption(option) { this.option = option; } }) },
};
context.window = context;
loadModule("components", context);
const { lineChart, barChart } = context.UI;
const lines = [
  { name: "GPU 0", points: [[10, 0], [20, null], [30, 75]] },
  { name: "GPU 1", points: [[10, 99]], dashed: true },
];
const line = lineChart({ clientWidth: 250 }, lines, { max: 100 }).option;
assert.equal(line.textStyle.fontFamily, "TestMono");
assert.equal(line.series[0].connectNulls, false);
assert.deepEqual(structuredClone(line.series[0].data), [[10000, 0], [20000, null], [30000, 75]]);
assert.notEqual(line.legend.data[0].icon, line.legend.data[1].icon);
const tooltip = line.tooltip.formatter([
  { seriesName: "zero", value: [10000, 0] },
  { seriesName: "missing", value: [10000, null] },
  { seriesName: "<GPU>", value: [10000, 99] },
]);
assert.match(tooltip, /&lt;GPU&gt;.*99%.*zero.*0%/);
assert.doesNotMatch(tooltip, /missing|<GPU>/);
const bar = barChart({}, ["Alice", "Bob"], [10, 0], { xName: "GPU hours" }).option;
assert.equal(bar.xAxis.name, "GPU hours");
assert.equal(bar.yAxis.axisLabel.fontFamily, "TestMono");
assert.deepEqual(bar.yAxis.data, ["Alice", "Bob"]);
assert.deepEqual(bar.series[0].data, [10, 0]);
