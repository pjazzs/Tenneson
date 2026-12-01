const request = require("supertest");
const app = require("../app");
const Admin = require("../models/Admin");
const bcrypt = require("bcrypt");

let superAdminToken;
let adminToken;

beforeEach(async () => {
  const password = await bcrypt.hash("password123", 10);

  // Create super admin
  await Admin.create({
    fullName: "Super Admin",
    email: "superadmin@test.com",
    password,
    role: "super_admin",
  });

  // Create normal admin
  await Admin.create({
    fullName: "Normal Admin",
    email: "admin@test.com",
    password,
    role: "admin",
    permissions: [],
  });

  // Login super admin
  const superLogin = await request(app).post("/api/v1/auth/login").send({
    email: "superadmin@test.com",
    password: "password123",
  });

  expect(superLogin.statusCode).toBe(200);
  expect(superLogin.body.token).toBeDefined();

  superAdminToken = superLogin.body.token;

  // Login normal admin
  const adminLogin = await request(app).post("/api/v1/auth/login").send({
    email: "admin@test.com",
    password: "password123",
  });

  expect(adminLogin.statusCode).toBe(200);
  expect(adminLogin.body.token).toBeDefined();

  adminToken = adminLogin.body.token;
});

describe("Authorization Middleware", () => {
  test("Should allow super admin access", async () => {
    const response = await request(app)
      .post("/api/v1/auth/register")
      .set("Authorization", `Bearer ${superAdminToken}`)
      .send({
        fullName: "Another Admin",
        email: "another@test.com",
        password: "password123",
        role: "admin",
      });

    expect(response.statusCode).toBe(201);
    expect(response.body.success).toBe(true);
  });

  test("Should block normal admin from super admin route", async () => {
    const response = await request(app)
      .post("/api/v1/auth/register")
      .set("Authorization", `Bearer ${adminToken}`)
      .send({
        fullName: "Another Admin",
        email: "another@test.com",
        password: "password123",
        role: "admin",
      });

    expect(response.statusCode).toBe(403);

    expect(response.body.success).toBe(false);
    expect(response.body.message).toBe(
      "You do not have permission to perform this action.",
    );
  });

  test("Should block request without token", async () => {
    const response = await request(app).post("/api/v1/auth/register").send({
      fullName: "Another Admin",
      email: "another@test.com",
      password: "password123",
      role: "admin",
    });

    expect(response.statusCode).toBe(401);
    expect(response.body.success).toBe(false);
  });

  test("Should prevent super admin role assignment during registration", async () => {
    const response = await request(app)
      .post("/api/v1/auth/register")
      .set("Authorization", `Bearer ${superAdminToken}`)
      .send({
        fullName: "Attempted Super Admin",
        email: "attempted-super@test.com",
        password: "password123",
        role: "super_admin",
      });

    expect(response.statusCode).toBe(201);
    expect(response.body.admin.role).toBe("admin");
    expect(response.body.admin.permissions).toEqual([]);

    const createdAdmin = await Admin.findOne({
      email: "attempted-super@test.com",
    });

    expect(createdAdmin.role).toBe("admin");
  });

  test("Should allow super admin to assign valid initial permissions", async () => {
    const response = await request(app)
      .post("/api/v1/auth/register")
      .set("Authorization", `Bearer ${superAdminToken}`)
      .send({
        fullName: "Admin With Permissions",
        email: "permissions@test.com",
        password: "password123",
        permissions: ["students.view", "students.create"],
      });

    expect(response.statusCode).toBe(201);
    expect(response.body.admin.role).toBe("admin");
    expect(response.body.admin.permissions).toEqual([
      "students.view",
      "students.create",
    ]);
  });

  test("Should allow admin with admins.create to register another normal admin", async () => {
    const password = await bcrypt.hash("password123", 10);

    await Admin.create({
      fullName: "Admin Creator",
      email: "creator@test.com",
      password,
      role: "admin",
      permissions: ["admins.create"],
    });

    const login = await request(app).post("/api/v1/auth/login").send({
      email: "creator@test.com",
      password: "password123",
    });

    expect(login.statusCode).toBe(200);

    const response = await request(app)
      .post("/api/v1/auth/register")
      .set("Authorization", `Bearer ${login.body.token}`)
      .send({
        fullName: "Created Admin",
        email: "created@test.com",
        password: "password123",
        role: "super_admin",
      });

    expect(response.statusCode).toBe(201);
    expect(response.body.admin.role).toBe("admin");
    expect(response.body.admin.permissions).toEqual([]);
  });

  test("Should prevent admin with admins.create from assigning permissions during registration", async () => {
    const password = await bcrypt.hash("password123", 10);

    await Admin.create({
      fullName: "Admin Creator",
      email: "creator@test.com",
      password,
      role: "admin",
      permissions: ["admins.create"],
    });

    const login = await request(app).post("/api/v1/auth/login").send({
      email: "creator@test.com",
      password: "password123",
    });

    const response = await request(app)
      .post("/api/v1/auth/register")
      .set("Authorization", `Bearer ${login.body.token}`)
      .send({
        fullName: "Privileged Admin",
        email: "privileged@test.com",
        password: "password123",
        permissions: ["admins.manage"],
      });

    expect(response.statusCode).toBe(403);
    expect(response.body.success).toBe(false);

    const createdAdmin = await Admin.findOne({
      email: "privileged@test.com",
    });

    expect(createdAdmin).toBeNull();
  });

  test("Should reject admin registration with a password shorter than 6 characters", async () => {
    const response = await request(app)
      .post("/api/v1/auth/register")
      .set("Authorization", `Bearer ${superAdminToken}`)
      .send({
        fullName: "Short Password Admin",
        email: "shortpassword@test.com",
        password: "12345",
      });

    expect(response.statusCode).toBe(400);
    expect(response.body.success).toBe(false);
    expect(response.body.message).toContain(
      "Password must be at least 6 characters",
    );
  });

  test("Should reject admin registration with a password exceeding 72 UTF-8 bytes", async () => {
    const response = await request(app)
      .post("/api/v1/auth/register")
      .set("Authorization", `Bearer ${superAdminToken}`)
      .send({
        fullName: "Long Password Admin",
        email: "longpassword@test.com",
        password: "a".repeat(73),
      });

    expect(response.statusCode).toBe(400);
    expect(response.body.success).toBe(false);
  });

  test("rejects an invalid email address", async () => {
    const response = await request(app)
      .post("/api/v1/auth/register")
      .set("Authorization", `Bearer ${superAdminToken}`)
      .send({
        fullName: "Invalid Email Admin",
        email: "not-an-email",
        password: "Password123!",
      });

    expect(response.statusCode).toBe(400);
    expect(response.body.success).toBe(false);
  });

  test("Should reject admin registration with a whitespace-only password", async () => {
    const response = await request(app)
      .post("/api/v1/auth/register")
      .set("Authorization", `Bearer ${superAdminToken}`)
      .send({
        fullName: "Whitespace Password Admin",
        email: "whitespacepassword@test.com",
        password: "        ",
      });

    expect(response.statusCode).toBe(400);
    expect(response.body.success).toBe(false);
  });
});
