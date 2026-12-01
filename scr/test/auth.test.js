const request = require("supertest");
const bcrypt = require("bcrypt");

const app = require("../app");
const Admin = require("../models/Admin");

describe("Authentication", () => {
  test("Login without email should return 400", async () => {
    const response = await request(app).post("/api/v1/auth/login").send({
      password: "Password1234",
    });

    expect(response.statusCode).toBe(400);
  });

  test("Login with a non-string email should return 400", async () => {
    const response = await request(app).post("/api/v1/auth/login").send({
      email: 12345,
      password: "Password1234",
    });

    expect(response.statusCode).toBe(400);
  });

  test("Login with an invalid email format should return 400", async () => {
    const response = await request(app).post("/api/v1/auth/login").send({
      email: "invalid-email",
      password: "Password1234",
    });

    expect(response.statusCode).toBe(400);
  });

  test("Login with an unknown email should return 401 without a token", async () => {
    const response = await request(app).post("/api/v1/auth/login").send({
      email: "unknown@example.com",
      password: "Password1234",
    });

    expect(response.statusCode).toBe(401);
    expect(response.body.success).toBe(false);
    expect(response.body.message).toBe("Invalid email or password.");
    expect(response.body.token).toBeUndefined();
  });

  test("Login should accept email with surrounding whitespace", async () => {
    const hashedPassword = await bcrypt.hash("Password1234", 12);

    await Admin.create({
      fullName: "Test Administrator",
      email: "test@example.com",
      password: hashedPassword,
      role: "admin",
      isActive: true,
    });

    const response = await request(app).post("/api/v1/auth/login").send({
      email: "  TEST@example.com  ",
      password: "Password1234",
    });

    expect(response.statusCode).toBe(200);
    expect(response.body.success).toBe(true);
    expect(response.body.token).toBeDefined();
  });

  test("Inactive admin should not receive an authentication token", async () => {
    const hashedPassword = await bcrypt.hash("Password1234", 12);

    await Admin.create({
      fullName: "Inactive Administrator",
      email: "inactive@example.com",
      password: hashedPassword,
      role: "admin",
      permissions: [],
      isActive: false,
    });

    const response = await request(app).post("/api/v1/auth/login").send({
      email: "inactive@example.com",
      password: "Password1234",
    });

    expect(response.statusCode).toBe(401);
    expect(response.body.success).toBe(false);
    expect(response.body.message).toBe("Invalid email or password.");
    expect(response.body.token).toBeUndefined();
  });
});
