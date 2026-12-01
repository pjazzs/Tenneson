const request = require("supertest");

const app = require("../app");
const Admin = require("../models/Admin");
const Department = require("../models/Department");
const generateToken = require("../utils/generateToken");

const API = "/api/v1";

const createAdmin = async ({
  role = "admin",
  permissions = [],
} = {}) => {
  const admin = await Admin.create({
    fullName: "Department Test Admin",
    email: `department-${Date.now()}-${Math.random()}@test.com`,
    password: "Password123!",
    role,
    permissions,
  });

  return generateToken(admin);
};

describe("Department routes", () => {
  test("requires authentication", async () => {
    const response = await request(app).get(`${API}/departments`);

    expect(response.status).toBe(401);
  });

  test("does not accept students.update as a substitute for departments.view", async () => {
    const token = await createAdmin({
      permissions: ["students.update"],
    });

    const response = await request(app)
      .get(`${API}/departments`)
      .set("Authorization", `Bearer ${token}`);

    expect(response.status).toBe(403);
  });

  test("requires departments.view permission", async () => {
    const token = await createAdmin();

    const response = await request(app)
      .get(`${API}/departments`)
      .set("Authorization", `Bearer ${token}`);

    expect(response.status).toBe(403);
  });

  test("allows an admin with departments.view and returns only active departments", async () => {
    const token = await createAdmin({
      permissions: ["departments.view"],
    });

    await Department.create([
      { name: "Arts", code: "ART", isActive: true },
      { name: "Science", code: "SCI", isActive: false },
      { name: "Commercial", code: "COM", isActive: true },
    ]);

    const response = await request(app)
      .get(`${API}/departments`)
      .set("Authorization", `Bearer ${token}`);

    expect(response.status).toBe(200);
    expect(response.body.success).toBe(true);
    expect(response.body.count).toBe(2);
    expect(response.body.departments).toHaveLength(2);

    expect(
      response.body.departments.map((department) => department.name),
    ).toEqual(["Arts", "Commercial"]);

    response.body.departments.forEach((department) => {
      expect(Object.keys(department).sort()).toEqual(
        ["_id", "code", "name"].sort(),
      );
    });
  });

  test("allows a superadmin without explicitly assigned departments.view", async () => {
    const token = await createAdmin({
      role: "super_admin",
    });

    await Department.create({
      name: "Arts",
      code: "ART",
      isActive: true,
    });

    const response = await request(app)
      .get(`${API}/departments`)
      .set("Authorization", `Bearer ${token}`);

    expect(response.status).toBe(200);
    expect(response.body.success).toBe(true);
    expect(response.body.count).toBe(1);
  });
});
