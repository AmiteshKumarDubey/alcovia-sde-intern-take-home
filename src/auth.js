const VALID_ROLES = new Set(["teen", "parent", "coach"]);

const ERROR_STATUS = {
  invalid_request: 400,
  needs_clarification: 400,
  forbidden: 403,
  not_found: 404
};

function sendError(res, code, message) {
  const status = ERROR_STATUS[code] || 400;
  return res.status(status).json({
    ok: false,
    error: { code, message }
  });
}

function sendSuccess(res, data) {
  return res.status(200).json({ ok: true, data });
}

function isPlainObject(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

/**
 * Resolves the authenticated caller and the exact Set of student_ids they may access.
 * Returns null if the caller_id is unknown or does not belong to the declared role.
 */
function resolveCallerScope(store, callerId, role) {
  const normalizedId = callerId.trim().toUpperCase();

  if (role === "teen") {
    const student = store.studentsById.get(normalizedId);
    if (!student) return null;
    return {
      callerId: student.student_id,
      role,
      allowedStudentIds: new Set([student.student_id])
    };
  }

  if (role === "parent") {
    const parent = store.parentsById.get(normalizedId);
    if (!parent) return null;
    const allowed = new Set(
      parent.student_ids.filter((sid) => store.studentsById.has(sid))
    );
    return {
      callerId: parent.parent_id,
      role,
      allowedStudentIds: allowed
    };
  }

  if (role === "coach") {
    const coach = store.coachesById.get(normalizedId);
    if (!coach) return null;
    const allowed = new Set(
      coach.student_ids.filter((sid) => store.studentsById.has(sid))
    );
    return {
      callerId: coach.coach_id,
      role,
      allowedStudentIds: allowed
    };
  }

  return null;
}

/**
 * Centralized authentication, privacy authorization, and envelope validation middleware.
 * Every POST /tools/:toolName request passes through here before any tool handler executes.
 */
function createToolMiddleware(store, toolsByName) {
  return (req, res) => {
    const toolName = req.params.toolName;
    const tool = toolsByName.get(toolName);
    if (!tool) {
      return sendError(res, "not_found", `Unknown tool: "${toolName}".`);
    }

    if (!isPlainObject(req.body)) {
      return sendError(res, "invalid_request", "Request body must be a JSON object.");
    }

    const { caller_id, role, args } = req.body;

    if (typeof caller_id !== "string" || caller_id.trim() === "") {
      return sendError(res, "invalid_request", "Missing or invalid caller_id.");
    }

    if (typeof role !== "string" || !VALID_ROLES.has(role)) {
      return sendError(
        res,
        "invalid_request",
        "Invalid role. Expected one of: teen, parent, coach."
      );
    }

    if (args !== undefined && !isPlainObject(args)) {
      return sendError(res, "invalid_request", "args must be a JSON object.");
    }

    const safeArgs = args || {};

    const scope = resolveCallerScope(store, caller_id, role);
    if (!scope) {
      return sendError(
        res,
        "forbidden",
        "Caller is not recognized or not authorized for the given role."
      );
    }

    // Centralized resource-level authorization before any tool logic runs.
    if (tool.access === "student_id") {
      if (safeArgs.student_id === undefined || (typeof safeArgs.student_id === "string" && safeArgs.student_id.trim() === "")) {
        if (scope.allowedStudentIds.size > 1) {
          return sendError(
            res,
            "needs_clarification",
            "Multiple students are linked to your account. Please specify which student_id to use."
          );
        }
        return sendError(res, "invalid_request", "Missing required argument: student_id.");
      }

      if (typeof safeArgs.student_id !== "string") {
        return sendError(res, "invalid_request", "student_id must be a string.");
      }

      const rawStudentArg = safeArgs.student_id.trim();
      const targetStudentId = rawStudentArg.toUpperCase();

      if (!scope.allowedStudentIds.has(targetStudentId)) {
        // Check only within authorized students if caller passed an ambiguous name instead of ID.
        const nameNeedle = rawStudentArg.toLowerCase();
        const authorizedNameMatches = [...scope.allowedStudentIds].filter((sid) =>
          store.studentsById.get(sid).name.toLowerCase().includes(nameNeedle)
        );
        if (authorizedNameMatches.length > 1) {
          return sendError(
            res,
            "needs_clarification",
            `Multiple authorized students match "${rawStudentArg}" (${authorizedNameMatches.join(", ")}). Please specify the exact student_id.`
          );
        }
        // Never leak whether an unauthorized student_id exists.
        return sendError(
          res,
          "forbidden",
          `Caller ${scope.callerId} (${scope.role}) is not authorized to access student ${targetStudentId}.`
        );
      }

      scope.targetStudentId = targetStudentId;
    } else if (tool.access === "session_id") {
      if (typeof safeArgs.session_id !== "string" || safeArgs.session_id.trim() === "") {
        return sendError(res, "invalid_request", "Missing or invalid required argument: session_id.");
      }

      const targetSessionId = safeArgs.session_id.trim().toUpperCase();
      const session = store.sessionsById.get(targetSessionId);
      if (!session) {
        return sendError(res, "not_found", `Session ${targetSessionId} was not found.`);
      }

      if (!scope.allowedStudentIds.has(session.student_id)) {
        return sendError(
          res,
          "forbidden",
          `Caller ${scope.callerId} (${scope.role}) is not authorized to modify session ${targetSessionId}.`
        );
      }

      scope.targetSession = session;
    }

    const result = tool.handler(store, scope, safeArgs);
    if (!result.ok) {
      return sendError(res, result.code, result.message);
    }
    return sendSuccess(res, result.data);
  };
}

module.exports = {
  createToolMiddleware,
  sendError,
  sendSuccess
};
