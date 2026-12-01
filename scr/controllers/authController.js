const Admin = require("../models/Admin");
const bcrypt = require("bcrypt");
const generateToken = require("../utils/generateToken");
const createAuditLog = require("../utils/createAuditLog");
const asyncHandler = require("express-async-handler");
const crypto = require("crypto");
const { PERMISSION_SET } = require("../constants/permissions");

// Generate a dummy bcrypt hash once per application process.
// Used to reduce timing differences for unknown email addresses.
const dummyPasswordHashPromise = bcrypt.hash(
  crypto.randomBytes(32).toString("hex"),
  12,
);

exports.registerAdmin = async (req, res) => {
  try {
    const { fullName, email, password, permissions } = req.body || {};

    // Validate required fields
    if (
      typeof fullName !== "string" ||
      !fullName.trim() ||
      typeof email !== "string" ||
      !email.trim() ||
      typeof password !== "string" ||
      !password.trim()
    ) {
      return res.status(400).json({
        success: false,
        message: "All fields are required.",
      });
    }

    if (password.length < 6 || Buffer.byteLength(password, "utf8") > 72) {
      return res.status(400).json({
        success: false,
        message:
          "Password must be at least 6 characters and no more than 72 bytes.",
      });
    }

    const normalizedEmail = email.trim().toLowerCase();
    const emailRegex = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

    if (normalizedEmail.length > 254 || !emailRegex.test(normalizedEmail)) {
      return res.status(400).json({
        success: false,
        message: "Please provide a valid email address.",
      });
    }

    // Validate permissions input
    if (permissions !== undefined && !Array.isArray(permissions)) {
      return res.status(400).json({
        success: false,
        message: "Permissions must be an array.",
      });
    }

    const requestedPermissions = permissions || [];

    // Reject invalid permission values
    if (
      requestedPermissions.some(
        (permission) =>
          typeof permission !== "string" || !PERMISSION_SET.has(permission),
      )
    ) {
      return res.status(400).json({
        success: false,
        message: "One or more permissions are invalid.",
      });
    }

    // Reject duplicate permissions
    if (new Set(requestedPermissions).size !== requestedPermissions.length) {
      return res.status(400).json({
        success: false,
        message: "Duplicate permissions are not allowed.",
      });
    }

    // Only super admins can assign initial permissions.
    if (req.admin.role !== "super_admin" && requestedPermissions.length > 0) {
      return res.status(403).json({
        success: false,
        message: "You cannot assign permissions during admin registration.",
      });
    }

    const existingAdmin = await Admin.findOne({
      email: normalizedEmail,
    });

    if (existingAdmin) {
      return res.status(409).json({
        success: false,
        message: "Admin already exists.",
      });
    }

    const hashedPassword = await bcrypt.hash(password, 12);

    // This endpoint can only create normal administrators.
    // Never trust the role supplied by the request body.
    const admin = await Admin.create({
      fullName: fullName.trim(),
      email: normalizedEmail,
      password: hashedPassword,
      role: "admin",
      permissions: req.admin.role === "super_admin" ? requestedPermissions : [],
    });

    const token = generateToken(admin);

    return res.status(201).json({
      success: true,
      message: "Admin registered successfully.",
      token,
      admin: {
        id: admin._id,
        fullName: admin.fullName,
        email: admin.email,
        role: admin.role,
        permissions: admin.permissions,
      },
    });
  } catch (error) {
    if (error.code === 11000) {
      return res.status(409).json({
        success: false,
        message: "Admin already exists.",
      });
    }

    console.error("Admin registration error:", error);

    return res.status(500).json({
      success: false,
      message: "An unexpected error occurred. Please try again.",
    });
  }
};

exports.loginAdmin = async (req, res) => {
  try {
    const { email, password } = req.body || {};

    // Validate input types
    if (typeof email !== "string" || typeof password !== "string") {
      return res.status(400).json({
        success: false,
        message: "Email and password are required.",
      });
    }

    // Normalize email
    const normalizedEmail = email.trim().toLowerCase();

    // Validate input lengths
    if (
      !normalizedEmail ||
      normalizedEmail.length > 254 ||
      !password ||
      password.length > 128
    ) {
      return res.status(400).json({
        success: false,
        message: "Invalid email or password format.",
      });
    }

    // Validate basic email format
    const emailRegex = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

    if (!emailRegex.test(normalizedEmail)) {
      return res.status(400).json({
        success: false,
        message: "Invalid email or password format.",
      });
    }

    // Find administrator
    const admin = await Admin.findOne({
      email: normalizedEmail,
    });

    // Always perform bcrypt comparison, even if the account doesn't exist.
    const passwordHash = admin
      ? admin.password
      : await dummyPasswordHashPromise;

    const isMatch = await bcrypt.compare(password, passwordHash);

    // Return the same response for unknown accounts and incorrect passwords.
    if (!admin || !isMatch) {
      return res.status(401).json({
        success: false,
        message: "Invalid email or password.",
      });
    }

    // Reject inactive administrators
    if (!admin.isActive) {
      return res.status(401).json({
        success: false,
        message: "Invalid email or password.",
      });
    }

    // Generate JWT
    const token = generateToken(admin);

    // Create audit log

    await createAuditLog({
      user: admin._id,
      action: "LOGIN",
      module: "AUTH",
      description: `${admin.fullName} logged into the system`,
      req,
    });

    // Send response
    res.status(200).json({
      success: true,
      message: "Login successful.",
      token,
      admin: {
        id: admin._id,
        fullName: admin.fullName,
        email: admin.email,
        role: admin.role,
        permissions: admin.permissions,
      },
    });
  } catch (error) {
    console.error("Admin login error:", error);

    return res.status(500).json({
      success: false,
      message: "An unexpected error occurred. Please try again.",
    });
  }
};


exports.changeAdminPassword = asyncHandler(async (req, res) => {
  const { currentPassword, newPassword } = req.body || {};

  // 1. Validate input types and required fields.
  if (
    typeof currentPassword !== "string" ||
    typeof newPassword !== "string" ||
    !currentPassword ||
    !newPassword
  ) {
    return res.status(400).json({
      success: false,
      message: "Current password and new password are required.",
    });
  }

  // 2. Validate new password length.
  if (newPassword.length < 8) {
    return res.status(400).json({
      success: false,
      message: "New password must be at least 8 characters long.",
    });
  }

  if (newPassword.length > 128) {
    return res.status(400).json({
      success: false,
      message: "New password must not exceed 128 characters.",
    });
  }

  // bcrypt only processes a maximum of 72 bytes.
  if (Buffer.byteLength(newPassword, "utf8") > 72) {
    return res.status(400).json({
      success: false,
      message: "New password must not exceed 72 bytes.",
    });
  }

  // 3. Validate password complexity.
  if (!/[A-Z]/.test(newPassword)) {
    return res.status(400).json({
      success: false,
      message: "New password must contain at least one uppercase letter.",
    });
  }

  if (!/[a-z]/.test(newPassword)) {
    return res.status(400).json({
      success: false,
      message: "New password must contain at least one lowercase letter.",
    });
  }

  if (!/[0-9]/.test(newPassword)) {
    return res.status(400).json({
      success: false,
      message: "New password must contain at least one number.",
    });
  }

  if (!/[^A-Za-z0-9]/.test(newPassword)) {
    return res.status(400).json({
      success: false,
      message: "New password must contain at least one special character.",
    });
  }

  // 4. Retrieve the authenticated admin.
  const admin = await Admin.findById(req.admin._id);

  if (!admin) {
    return res.status(404).json({
      success: false,
      message: "Admin not found.",
    });
  }

  // 5. Verify the current password.
  const isCurrentPasswordValid = await bcrypt.compare(
    currentPassword,
    admin.password,
  );

  if (!isCurrentPasswordValid) {
    return res.status(401).json({
      success: false,
      message: "Current password is incorrect.",
    });
  }

  // 6. Prevent password reuse.
  const isPasswordReused = await bcrypt.compare(newPassword, admin.password);

  if (isPasswordReused) {
    return res.status(400).json({
      success: false,
      message: "New password must be different from your current password.",
    });
  }

  // 7. Hash the new password.
  const hashedPassword = await bcrypt.hash(newPassword, 12);

  admin.password = hashedPassword;

  // 8. Revoke previously issued admin tokens.
  admin.tokenVersion = (admin.tokenVersion || 0) + 1;

  // 9. Save the updated admin.
  await admin.save();

  // 10. Record the password change.
  await createAuditLog({
    user: admin._id,
    action: "CHANGE_PASSWORD",
    module: "AUTH",
    description: `${admin.fullName} changed their password`,
    req,
  });

  // 11. Issue a replacement token.
  const token = generateToken(admin);

  return res.status(200).json({
    success: true,
    message: "Password changed successfully.",
    token,
  });
});
