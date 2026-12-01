const request = require("supertest");

const app = require("../app");
const Admin = require("../models/Admin");
const Subject = require("../models/Subject");
const generateToken = require("../utils/generateToken");

const API = "/api/v1";

const createAdmin = async (permissions = []) => {
  const admin = await Admin.create({
    fullName: "Subject Test Admin",
    email: `subject-${Date.now()}-${Math.random()}@test.com`,
    password: "Password123!",
    role: "admin",
    permissions,
  });

  return generateToken(admin);
};

describe("Subject routes", () => {
  let token;
  let mathematics;
  let biology;
  let inactiveSubject;

  beforeEach(async () => {
    token = await createAdmin(["subjects.view"]);

    [mathematics, biology, inactiveSubject] = await Subject.create([
      {
        name: "Mathematics",
        code: "MTH",
        isActive: true,
      },
      {
        name: "Biology",
        code: "BIO",
        isActive: true,
      },
      {
        name: "Inactive Subject",
        code: "INA",
        isActive: false,
      },
    ]);
  });

  describe("GET /subjects", () => {
    test("requires authentication", async () => {
      const response = await request(app).get(`${API}/subjects`);

      expect(response.status).toBe(401);
    });

    test("requires subjects.view permission", async () => {
      const restrictedToken = await createAdmin(["students.view"]);

      const response = await request(app)
        .get(`${API}/subjects`)
        .set("Authorization", `Bearer ${restrictedToken}`);

      expect(response.status).toBe(403);
    });

    test("returns all subjects when no active filter is supplied", async () => {
      const response = await request(app)
        .get(`${API}/subjects`)
        .set("Authorization", `Bearer ${token}`);

      expect(response.status).toBe(200);
      expect(response.body.success).toBe(true);
      expect(response.body.count).toBe(3);
      expect(response.body.subjects).toHaveLength(3);

      expect(
        response.body.subjects.map((subject) => subject.name),
      ).toEqual(["Biology", "Inactive Subject", "Mathematics"]);
    });

    test("returns only active subjects when active=true", async () => {
      const response = await request(app)
        .get(`${API}/subjects?active=true`)
        .set("Authorization", `Bearer ${token}`);

      expect(response.status).toBe(200);
      expect(response.body.count).toBe(2);

      expect(
        response.body.subjects.every((subject) => subject.isActive === true),
      ).toBe(true);
    });

    test("returns only inactive subjects when active=false", async () => {
      const response = await request(app)
        .get(`${API}/subjects?active=false`)
        .set("Authorization", `Bearer ${token}`);

      expect(response.status).toBe(200);
      expect(response.body.count).toBe(1);
      expect(response.body.subjects[0].name).toBe("Inactive Subject");
    });

    test("rejects an invalid active filter", async () => {
      const response = await request(app)
        .get(`${API}/subjects?active=invalid`)
        .set("Authorization", `Bearer ${token}`);

      expect(response.status).toBe(400);
      expect(response.body.success).toBe(false);
    });

    test("returns only explicitly selected subject fields", async () => {
      const response = await request(app)
        .get(`${API}/subjects`)
        .set("Authorization", `Bearer ${token}`);

      expect(response.status).toBe(200);

      response.body.subjects.forEach((subject) => {
        expect(Object.keys(subject).sort()).toEqual(
          [
            "_id",
            "name",
            "code",
            "isActive",
            "createdAt",
            "updatedAt",
          ].sort(),
        );
      });
    });
  });

  describe("GET /subjects/:id", () => {
    test("requires authentication", async () => {
      const response = await request(app).get(
        `${API}/subjects/${mathematics._id}`,
      );

      expect(response.status).toBe(401);
    });

    test("requires subjects.view permission", async () => {
      const restrictedToken = await createAdmin([]);

      const response = await request(app)
        .get(`${API}/subjects/${mathematics._id}`)
        .set("Authorization", `Bearer ${restrictedToken}`);

      expect(response.status).toBe(403);
    });

    test("returns a subject by ID", async () => {
      const response = await request(app)
        .get(`${API}/subjects/${mathematics._id}`)
        .set("Authorization", `Bearer ${token}`);

      expect(response.status).toBe(200);
      expect(response.body.success).toBe(true);
      expect(response.body.subject.name).toBe("Mathematics");
      expect(response.body.subject.code).toBe("MTH");
    });

    test("rejects an invalid subject ID", async () => {
      const response = await request(app)
        .get(`${API}/subjects/invalid-id`)
        .set("Authorization", `Bearer ${token}`);

      expect(response.status).toBe(400);
      expect(response.body.success).toBe(false);
    });

    test("returns 404 when the subject does not exist", async () => {
      const missingId = "650000000000000000000000";

      const response = await request(app)
        .get(`${API}/subjects/${missingId}`)
        .set("Authorization", `Bearer ${token}`);

      expect(response.status).toBe(404);
      expect(response.body.success).toBe(false);
    });
  });
});
