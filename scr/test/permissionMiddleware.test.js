const { authorizePermission } = require("../middleware/permissionMiddleware");

describe("Permission Middleware", () => {
  let req;
  let res;
  let next;

  beforeEach(() => {
    req = {
      admin: {
        role: "admin",
        permissions: [],
      },
    };

    res = {
      status: jest.fn().mockReturnThis(),
      json: jest.fn(),
    };

    next = jest.fn();
  });

  test("Should allow super admin without individual permissions", () => {
    req.admin = {
      role: "super_admin",
      permissions: [],
    };

    authorizePermission("students.create")(req, res, next);

    expect(next).toHaveBeenCalledTimes(1);
    expect(res.status).not.toHaveBeenCalled();
    expect(res.json).not.toHaveBeenCalled();
  });

  test("Should allow admin with the required permission", () => {
    req.admin.permissions = ["students.create"];

    authorizePermission("students.create")(req, res, next);

    expect(next).toHaveBeenCalledTimes(1);
    expect(res.status).not.toHaveBeenCalled();
  });

  test("Should reject admin without the required permission", () => {
    req.admin.permissions = ["students.view"];

    authorizePermission("students.create")(req, res, next);

    expect(res.status).toHaveBeenCalledWith(403);
    expect(res.json).toHaveBeenCalledWith({
      success: false,
      message: "You do not have permission to perform this action.",
    });
    expect(next).not.toHaveBeenCalled();
  });

  test("Should reject admin with an empty permissions array", () => {
    req.admin.permissions = [];

    authorizePermission("students.create")(req, res, next);

    expect(res.status).toHaveBeenCalledWith(403);
    expect(next).not.toHaveBeenCalled();
  });

  test("Should reject admin with missing permissions", () => {
    delete req.admin.permissions;

    authorizePermission("students.create")(req, res, next);

    expect(res.status).toHaveBeenCalledWith(403);
    expect(next).not.toHaveBeenCalled();
  });

  test("Should reject admin with invalid permissions type", () => {
    req.admin.permissions = "students.create";

    authorizePermission("students.create")(req, res, next);

    expect(res.status).toHaveBeenCalledWith(403);
    expect(next).not.toHaveBeenCalled();
  });

  test("Should reject request without admin context", () => {
    req.admin = undefined;

    authorizePermission("students.create")(req, res, next);

    expect(res.status).toHaveBeenCalledWith(401);
    expect(res.json).toHaveBeenCalledWith({
      success: false,
      message: "Authentication is required.",
    });
    expect(next).not.toHaveBeenCalled();
  });

  test("Should reject null admin context", () => {
    req.admin = null;

    authorizePermission("students.create")(req, res, next);

    expect(res.status).toHaveBeenCalledWith(401);
    expect(next).not.toHaveBeenCalled();
  });

  test("Should reject array admin context", () => {
    req.admin = [];

    authorizePermission("students.create")(req, res, next);

    expect(res.status).toHaveBeenCalledWith(401);
    expect(next).not.toHaveBeenCalled();
  });

  test("Should reject non-object admin context", () => {
    req.admin = "admin";

    authorizePermission("students.create")(req, res, next);

    expect(res.status).toHaveBeenCalledWith(401);
    expect(next).not.toHaveBeenCalled();
  });
});
