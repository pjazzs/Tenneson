const request = require("supertest");

const app = require("../app");
const Admin = require("../models/Admin");
const AcademicSession = require("../models/AcademicSession");
const Result = require("../models/Result");
const SubjectResultResponsibility = require("../models/SubjectResultResponsibility");
const SubjectResultSubmission = require("../models/SubjectResultSubmission");
const generateToken = require("../utils/generateToken");

const API = "/api/v1";

let adminToken;

const createAdmin = async (permissions = []) => {
  const admin = await Admin.create({
    fullName: "Academic Session Test Admin",
    email: `academic-${Date.now()}-${Math.random()}@test.com`,
    password: "Password123!",
    role: "admin",
    permissions,
  });

  return generateToken(admin);
};

const createSession = async () => {
  return AcademicSession.create({
    name: "2025/2026",
    isActive: true,
    terms: [
      { key: "first", name: "First Term", isActive: true },
      { key: "second", name: "Second Term", isActive: false },
      { key: "third", name: "Third Term", isActive: false },
    ],
  });
};

const updateSession = (id, body) =>
  request(app)
    .put(`${API}/academic-sessions/${id}`)
    .set("Authorization", `Bearer ${adminToken}`)
    .send(body);

beforeEach(async () => {
  adminToken = await createAdmin([
    "academic-sessions.view",
    "academic-sessions.create",
    "academic-sessions.update",
  ]);
});

describe("Academic session routes", () => {
  test("requires authentication", async () => {
    const response = await request(app).get(
      `${API}/academic-sessions`,
    );

    expect(response.status).toBe(401);
  });

  test("requires the appropriate permission", async () => {
    const token = await createAdmin([]);

    const response = await request(app)
      .get(`${API}/academic-sessions`)
      .set("Authorization", `Bearer ${token}`);

    expect(response.status).toBe(403);
  });

  test("creates an academic session", async () => {
    const response = await request(app)
      .post(`${API}/academic-sessions`)
      .set("Authorization", `Bearer ${adminToken}`)
      .send({
        name: "2026/2027",
        isActive: true,
      });

    expect(response.status).toBe(201);
    expect(response.body.success).toBe(true);
    expect(response.body.academicSession.name).toBe("2026/2027");
  });

  test("rejects a malformed create body", async () => {
    const response = await request(app)
      .post(`${API}/academic-sessions`)
      .set("Authorization", `Bearer ${adminToken}`)
      .send([]);

    expect(response.status).toBe(400);
  });

  test("rejects an empty session name", async () => {
    const response = await request(app)
      .post(`${API}/academic-sessions`)
      .set("Authorization", `Bearer ${adminToken}`)
      .send({ name: "   " });

    expect(response.status).toBe(400);
  });

  test("rejects duplicate term keys", async () => {
    const response = await request(app)
      .post(`${API}/academic-sessions`)
      .set("Authorization", `Bearer ${adminToken}`)
      .send({
        name: "2026/2027",
        terms: [
          { key: "first", name: "First Term" },
          { key: "first", name: "First Term" },
        ],
      });

    expect(response.status).toBe(400);
  });

  test("rejects invalid term date ordering", async () => {
    const response = await request(app)
      .post(`${API}/academic-sessions`)
      .set("Authorization", `Bearer ${adminToken}`)
      .send({
        name: "2026/2027",
        terms: [
          {
            key: "first",
            name: "First Term",
            startDate: "2026-09-10",
            endDate: "2026-09-01",
          },
        ],
      });

    expect(response.status).toBe(400);
  });

  test("rejects resumption before closing date", async () => {
    const response = await request(app)
      .post(`${API}/academic-sessions`)
      .set("Authorization", `Bearer ${adminToken}`)
      .send({
        name: "2026/2027",
        terms: [
          {
            key: "first",
            name: "First Term",
            closingDate: "2026-12-20",
            resumptionDate: "2026-12-10",
          },
        ],
      });

    expect(response.status).toBe(400);
  });

  test("updates an academic session", async () => {
    const session = await createSession();

    const response = await updateSession(session._id, {
      name: "2025/2026 Updated",
      isActive: false,
    });

    expect(response.status).toBe(200);
    expect(response.body.academicSession.name).toBe(
      "2025/2026 Updated",
    );
    expect(response.body.academicSession.isActive).toBe(false);
  });

  test("rejects a malformed update body", async () => {
    const session = await createSession();

    const response = await updateSession(session._id, []);

    expect(response.status).toBe(400);
  });

  test("rejects invalid active query values", async () => {
    const response = await request(app)
      .get(`${API}/academic-sessions?active=yes`)
      .set("Authorization", `Bearer ${adminToken}`);

    expect(response.status).toBe(400);
  });

  test("returns an academic session by ID", async () => {
    const session = await createSession();

    const response = await request(app)
      .get(`${API}/academic-sessions/${session._id}`)
      .set("Authorization", `Bearer ${adminToken}`);

    expect(response.status).toBe(200);
    expect(response.body.academicSession._id).toBe(
      session._id.toString(),
    );
  });

  test("rejects invalid academic session IDs", async () => {
    const response = await request(app)
      .get(`${API}/academic-sessions/not-an-id`)
      .set("Authorization", `Bearer ${adminToken}`);

    expect(response.status).toBe(400);
  });

  test("returns 404 for an unknown academic session", async () => {
    const id = "507f1f77bcf86cd799439011";

    const response = await request(app)
      .get(`${API}/academic-sessions/${id}`)
      .set("Authorization", `Bearer ${adminToken}`);

    expect(response.status).toBe(404);
  });
});

describe("Academic session term protection", () => {
  test("allows removing a term that is not in use", async () => {
    const session = await createSession();

    const response = await updateSession(session._id, {
      terms: [
        { key: "first", name: "First Term", isActive: true },
        { key: "second", name: "Second Term", isActive: false },
      ],
    });

    expect(response.status).toBe(200);
    expect(response.body.academicSession.terms).toHaveLength(2);
  });

  test("prevents removing a term referenced by a result", async () => {
    const session = await createSession();

    jest.spyOn(Result, "countDocuments").mockResolvedValue(1);
    jest.spyOn(SubjectResultResponsibility, "countDocuments")
      .mockResolvedValue(0);
    jest.spyOn(SubjectResultSubmission, "countDocuments")
      .mockResolvedValue(0);

    try {
      const response = await updateSession(session._id, {
        terms: [
          { key: "second", name: "Second Term" },
          { key: "third", name: "Third Term" },
        ],
      });

      expect(response.status).toBe(409);
      expect(response.body.message).toMatch(/cannot be removed/i);
    } finally {
      jest.restoreAllMocks();
    }
  });

  test("prevents removing a term referenced by a teacher responsibility", async () => {
    const session = await createSession();

    jest.spyOn(Result, "countDocuments").mockResolvedValue(0);
    jest.spyOn(SubjectResultResponsibility, "countDocuments")
      .mockResolvedValue(1);
    jest.spyOn(SubjectResultSubmission, "countDocuments")
      .mockResolvedValue(0);

    try {
      const response = await updateSession(session._id, {
        terms: [
          { key: "second", name: "Second Term" },
          { key: "third", name: "Third Term" },
        ],
      });

      expect(response.status).toBe(409);
    } finally {
      jest.restoreAllMocks();
    }
  });

  test("prevents removing a term referenced by a subject submission", async () => {
    const session = await createSession();

    jest.spyOn(Result, "countDocuments").mockResolvedValue(0);
    jest.spyOn(SubjectResultResponsibility, "countDocuments")
      .mockResolvedValue(0);
    jest.spyOn(SubjectResultSubmission, "countDocuments")
      .mockResolvedValue(1);

    try {
      const response = await updateSession(session._id, {
        terms: [
          { key: "second", name: "Second Term" },
          { key: "third", name: "Third Term" },
        ],
      });

      expect(response.status).toBe(409);
    } finally {
      jest.restoreAllMocks();
    }
  });
});
