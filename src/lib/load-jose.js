// Keep native ESM import at the CommonJS boundary used by the Lambda runtime.
exports.loadJose = () => import("jose");
