const mongoose = require("mongoose");

const DEPARTMENT_CODES = Object.freeze({
  Arts: "ART",
  Science: "SCI",
  Commercial: "COM",
});

const DEPARTMENTS = Object.freeze(Object.keys(DEPARTMENT_CODES));

const departmentSchema = new mongoose.Schema(
  {
    name: {
      type: String,
      required: [true, "Department name is required."],
      enum: DEPARTMENTS,
      trim: true,
    },

    code: {
      type: String,
      required: [true, "Department code is required."],
      enum: Object.values(DEPARTMENT_CODES),
      uppercase: true,
      trim: true,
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

departmentSchema.pre("validate", function () {
  if (this.name && this.code && DEPARTMENT_CODES[this.name] !== this.code) {
    this.invalidate(
      "code",
      `The code for ${this.name} must be ${DEPARTMENT_CODES[this.name]}.`,
    );
  }
});
departmentSchema.index(
  { name: 1 },
  {
    unique: true,
    collation: {
      locale: "en",
      strength: 2,
    },
  },
);

departmentSchema.index({ code: 1 }, { unique: true });

const Department =
  mongoose.models.Department || mongoose.model("Department", departmentSchema);

module.exports = Department;
module.exports.DEPARTMENTS = DEPARTMENTS;
module.exports.DEPARTMENT_CODES = DEPARTMENT_CODES;
