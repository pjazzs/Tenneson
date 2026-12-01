const authorizePermission = (permission) => {
  return (req, res, next) => {
    // Authentication context must exist.
    if (
      !req.admin ||
      typeof req.admin !== "object" ||
      Array.isArray(req.admin)
    ) {
      return res.status(401).json({
        success: false,
        message: "Authentication is required.",
      });
    }

    // Super admins bypass individual permission checks.
    if (req.admin.role === "super_admin") {
      return next();
    }

    // Normal admins must have the required permission.
    if (
      !Array.isArray(req.admin.permissions) ||
      !req.admin.permissions.includes(permission)
    ) {
      return res.status(403).json({
        success: false,
        message: "You do not have permission to perform this action.",
      });
    }

    return next();
  };
};

module.exports = {
  authorizePermission,
};
