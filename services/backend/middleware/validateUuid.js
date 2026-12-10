const UUID_REGEX = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

function isValidUuid(value) {
  return typeof value === 'string' && UUID_REGEX.test(value.trim());
}

function requireUuidParams(...paramNames) {
  return (req, res, next) => {
    for (const name of paramNames) {
      const val = req.params?.[name];
      if (!isValidUuid(val)) {
        return res.status(400).json({
          success: false,
          message: `Invalid ${name} format.`,
        });
      }
    }
    return next();
  };
}

module.exports = { UUID_REGEX, isValidUuid, requireUuidParams };
