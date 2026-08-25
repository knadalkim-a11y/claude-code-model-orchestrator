const { add } = await import("../src/add.mjs");

if (add(40, 2) !== 42) process.exitCode = 1;
