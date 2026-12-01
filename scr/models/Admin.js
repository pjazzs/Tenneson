const mongoose = require("mongoose");
const { PERMISSION_SET } = require("../constants/permissions");

const adminSchema = new mongoose.Schema(
  {
    fullName: {
      type: String,
      required: true,
      trim: true,
    },

    email: {
      type: String,
      required: true,
      unique: true,
      lowercase: true,
      trim: true,
    },

    password: {
      type: String,
      required: true,
      minlength: 6,
    },

    role: {
      type: String,
      enum: ["super_admin", "admin"],
      default: "admin",
    },

    permissions: {
      type: [
        {
          type: String,
          enum: {
            values: [...PERMISSION_SET],
            message: "Invalid permission: {VALUE}",
          },
        },
      ],
      default: [],
      validate: {
        validator: (permissions) =>
          Array.isArray(permissions) &&
          permissions.length === new Set(permissions).size,
        message: "Duplicate permissions are not allowed.",
      },
    },

    tokenVersion: {
      type: Number,
      default: 0,
    },

    isActive: {
      type: Boolean,
      default: true,
    },
  },
  {
    timestamps: true,
  },
);

const Admin = mongoose.models.Admin || mongoose.model("Admin", adminSchema);

module.exports = Admin;
