import csv
import io
import json
import math
import os
import secrets
import sqlite3
import uuid
from contextlib import contextmanager
from datetime import date, datetime
from functools import wraps
from pathlib import Path

from flask import (
    Flask, abort, flash, jsonify, redirect, render_template, request, send_file,
    session, url_for,
)
from PIL import Image, UnidentifiedImageError
from werkzeug.security import check_password_hash, generate_password_hash
from werkzeug.utils import secure_filename

ROOT = Path(__file__).resolve().parent
DB_PATH = ROOT / "database.db"
PHOTO_DIR = ROOT / "static" / "photos"
ORG_TYPES = ("Office", "School", "Company")
LOGIN_ORG_TYPES = ORG_TYPES + ("College",)
ALLOWED_ROLES = ("Student", "Staff")
FACE_MATCH_THRESHOLD = 0.5
NO_FACE_MESSAGE = "No face detected, please try again with a clear front photo"
DIRECT_OPEN_MODE = os.environ.get("SMARTATTEND_DIRECT_OPEN", "1").lower() in {
    "1", "true", "yes", "on"
}

app = Flask(__name__)
app.secret_key = os.environ.get("SMARTATTEND_SECRET_KEY") or secrets.token_hex(32)
app.config["MAX_CONTENT_LENGTH"] = 8 * 1024 * 1024
PHOTO_DIR.mkdir(parents=True, exist_ok=True)


@contextmanager
def get_db():
    """Open a database connection with dictionary-like rows."""
    connection = sqlite3.connect(DB_PATH, timeout=15)
    connection.row_factory = sqlite3.Row
    connection.execute("PRAGMA foreign_keys = ON")
    try:
        yield connection
        connection.commit()
    except Exception:
        connection.rollback()
        raise
    finally:
        connection.close()


def init_db():
    """Create the database tables and indexes on the first run."""
    with get_db() as db:
        db.executescript(
            """
            CREATE TABLE IF NOT EXISTS organizations (
                id INTEGER PRIMARY KEY,
                org_name TEXT NOT NULL,
                org_type TEXT NOT NULL,
                address TEXT NOT NULL DEFAULT '',
                admin_email TEXT NOT NULL
            );
            CREATE TABLE IF NOT EXISTS users (
                id INTEGER PRIMARY KEY,
                name TEXT NOT NULL,
                user_id_number TEXT NOT NULL UNIQUE,
                password TEXT NOT NULL,
                role TEXT NOT NULL,
                org_id INTEGER,
                class_or_department TEXT NOT NULL DEFAULT '',
                mobile_number TEXT NOT NULL DEFAULT '',
                photo_path TEXT,
                face_encoding BLOB,
                created_at TEXT NOT NULL DEFAULT '',
                FOREIGN KEY (org_id) REFERENCES organizations(id)
            );
            CREATE TABLE IF NOT EXISTS attendance (
                id INTEGER PRIMARY KEY,
                user_id INTEGER NOT NULL,
                org_id INTEGER NOT NULL,
                date TEXT NOT NULL,
                time TEXT NOT NULL,
                status TEXT NOT NULL CHECK (status IN ('Present', 'Absent', 'Late')),
                FOREIGN KEY (user_id) REFERENCES users(id),
                FOREIGN KEY (org_id) REFERENCES organizations(id),
                UNIQUE (user_id, date)
            );
            CREATE INDEX IF NOT EXISTS idx_attendance_org_date
                ON attendance(org_id, date);
            CREATE INDEX IF NOT EXISTS idx_users_org ON users(org_id);
            """
        )
        columns = {row["name"] for row in db.execute("PRAGMA table_info(users)")}
        if "created_at" not in columns:
            db.execute("ALTER TABLE users ADD COLUMN created_at TEXT NOT NULL DEFAULT ''")
        if "mobile_number" not in columns:
            db.execute("ALTER TABLE users ADD COLUMN mobile_number TEXT NOT NULL DEFAULT ''")
        if "must_change_password" not in columns:
            db.execute(
                "ALTER TABLE users ADD COLUMN must_change_password INTEGER NOT NULL DEFAULT 0"
            )
        if "auth_version" not in columns:
            db.execute(
                "ALTER TABLE users ADD COLUMN auth_version INTEGER NOT NULL DEFAULT 0"
            )
        db.execute(
            "UPDATE users SET created_at = ? WHERE created_at = ''",
            (date.today().isoformat(),),
        )
        super_id = os.environ.get("SMARTATTEND_SUPERADMIN_ID", "").strip()
        super_password = os.environ.get("SMARTATTEND_SUPERADMIN_PASSWORD", "")
        if super_id and super_password:
            existing = db.execute(
                "SELECT id FROM users WHERE user_id_number = ?", (super_id,)
            ).fetchone()
            if not existing:
                db.execute(
                    """INSERT INTO users
                       (name, user_id_number, password, role, org_id, created_at)
                       VALUES (?, ?, ?, 'super_admin', NULL, ?)""",
                    (
                        os.environ.get("SMARTATTEND_SUPERADMIN_NAME", "Super Admin"),
                        super_id,
                        generate_password_hash(super_password),
                        date.today().isoformat(),
                    ),
                )


def current_user():
    """Return the signed-in user and their organization, if any."""
    user_id = session.get("user_id")
    if not user_id:
        return None
    with get_db() as db:
        user = db.execute(
            """SELECT users.*, organizations.org_name, organizations.org_type
               FROM users LEFT JOIN organizations ON organizations.id = users.org_id
               WHERE users.id = ?""",
            (user_id,),
        ).fetchone()
    if not user or session.get("auth_version") != user["auth_version"]:
        session.clear()
        return None
    return user


@app.before_request
def protect_member_photos():
    """Keep uploaded face photos visible only to their owner or authorized staff."""
    if request.endpoint != "static":
        return None
    filename = (request.view_args or {}).get("filename", "")
    if not filename.startswith("photos/"):
        return None
    photo_name = filename[len("photos/"):]
    if not photo_name or "/" in photo_name or "\\" in photo_name:
        abort(404)
    user = current_user()
    if not user:
        abort(404)
    with get_db() as db:
        owner = db.execute(
            "SELECT id, org_id FROM users WHERE photo_path = ?",
            ("photos/" + photo_name,),
        ).fetchone()
    if not owner:
        abort(404)
    is_staff = user["role"] in ("teacher", "manager", "admin")
    if (user["role"] != "super_admin"
            and user["id"] != owner["id"]
            and not (is_staff and user["org_id"] == owner["org_id"])):
        abort(404)
    return None


@app.before_request
def require_password_change():
    """Keep accounts with temporary credentials on the password-change page."""
    if request.endpoint in ("change_password", "logout", "student_logout", "static"):
        return None
    user = current_user()
    if user and user["must_change_password"]:
        return redirect(url_for("change_password"))
    return None


def login_required(view):
    """Require a signed-in account before opening a page."""
    @wraps(view)
    def wrapped(*args, **kwargs):
        if not current_user():
            flash("Please log in to continue.", "warning")
            return redirect(url_for("login"))
        return view(*args, **kwargs)
    return wrapped


def staff_required(view):
    """Allow organization staff and super administrators to open a page."""
    @wraps(view)
    def wrapped(*args, **kwargs):
        user = current_user()
        if not user:
            flash("Please log in to continue.", "warning")
            return redirect(url_for("login"))
        if user["role"] not in ("teacher", "manager", "admin", "super_admin"):
            flash("This page is available to staff only.", "danger")
            return redirect(url_for("my_attendance"))
        return view(*args, **kwargs)
    return wrapped


def student_required(view):
    """Allow only signed-in students to use the student attendance flow."""
    @wraps(view)
    def wrapped(*args, **kwargs):
        user = current_user()
        if not user:
            return redirect(url_for("student_login"))
        if user["role"] != "student":
            flash("This page is available to student accounts only.", "warning")
            return redirect(url_for("student_login"))
        return view(*args, **kwargs)
    return wrapped


def org_scope(user, alias="users"):
    """Return a safe SQL clause and parameters for the user's organization."""
    if user["role"] == "super_admin":
        return "1 = 1", []
    return alias + ".org_id = ?", [user["org_id"]]


def staff_org_id(user):
    """Return the organization id for organization-scoped staff pages."""
    if user["role"] == "super_admin":
        requested = request.values.get("org_id", type=int)
        return requested
    return user["org_id"]


def save_member_photo(file_storage):
    """Validate an uploaded image and save it under a random filename."""
    if not file_storage or not file_storage.filename:
        raise ValueError("Please upload a photo or capture one with your webcam.")
    if not secure_filename(file_storage.filename):
        raise ValueError("Please choose a valid image file.")
    try:
        image = Image.open(file_storage.stream)
        image.load()
        image = image.convert("RGB")
    except (UnidentifiedImageError, OSError, ValueError):
        raise ValueError("The uploaded file is not a valid image.")
    if image.width < 80 or image.height < 80:
        raise ValueError("Please use a clear photo at least 80 × 80 pixels.")
    filename = uuid.uuid4().hex + ".jpg"
    image.save(PHOTO_DIR / filename, format="JPEG", quality=90)
    return "photos/" + filename


def parse_face_descriptor(value):
    """Validate and serialize a face-api.js 128-value face descriptor."""
    try:
        descriptor = json.loads(value)
    except (TypeError, json.JSONDecodeError):
        raise ValueError("Please capture or upload a photo with one clear face.")
    if not isinstance(descriptor, list) or len(descriptor) != 128:
        raise ValueError("The face scan was invalid. Please try the photo again.")
    if any(isinstance(item, bool)
           or not isinstance(item, (int, float)) or not math.isfinite(item)
           for item in descriptor):
        raise ValueError("The face scan was invalid. Please try the photo again.")
    return json.dumps(descriptor, separators=(",", ":")).encode("utf-8")


def decode_face_descriptor(value):
    """Return a valid browser descriptor or None for legacy/invalid encodings."""
    try:
        descriptor = json.loads(value.decode("utf-8"))
    except (AttributeError, UnicodeDecodeError, json.JSONDecodeError):
        return None
    if not isinstance(descriptor, list) or len(descriptor) != 128:
        return None
    if any(isinstance(item, bool)
           or not isinstance(item, (int, float)) or not math.isfinite(item)
           for item in descriptor):
        return None
    return descriptor


def find_matching_member_id(db, descriptor):
    """Return a previously registered ID for the same face, if any."""
    for row in db.execute(
        "SELECT user_id_number, face_encoding FROM users WHERE face_encoding IS NOT NULL"
    ):
        existing = decode_face_descriptor(row["face_encoding"])
        if existing is None:
            continue
        distance = math.sqrt(sum(
            (left - right) ** 2 for left, right in zip(descriptor, existing)
        ))
        if distance <= FACE_MATCH_THRESHOLD:
            return row["user_id_number"]
    return None


def mark_attendance(user_id, org_id, now=None):
    """Mark a recognized member present without creating a daily duplicate."""
    moment = now or datetime.now()
    day = moment.date().isoformat()
    stamp = moment.strftime("%H:%M:%S")
    status = "Present"
    with get_db() as db:
        existing = db.execute(
            "SELECT id, status FROM attendance WHERE user_id = ? AND date = ?",
            (user_id, day),
        ).fetchone()
        if existing and existing["status"] != "Absent":
            return False, existing["status"], stamp
        if existing:
            db.execute(
                "UPDATE attendance SET time = ?, status = ? WHERE id = ?",
                (stamp, status, existing["id"]),
            )
        else:
            db.execute(
                """INSERT INTO attendance (user_id, org_id, date, time, status)
                   VALUES (?, ?, ?, ?, ?)""",
                (user_id, org_id, day, stamp, status),
            )
    return True, status, stamp


def ensure_today_absences(org_id):
    """Add today's missing members as absent; recognition may update them later."""
    today = date.today().isoformat()
    with get_db() as db:
        db.execute(
            """INSERT OR IGNORE INTO attendance (user_id, org_id, date, time, status)
               SELECT id, org_id, ?, '', 'Absent' FROM users
               WHERE org_id = ? AND role IN ('student', 'employee', 'staff')""",
            (today, org_id),
        )


@app.context_processor
def inject_user():
    """Make the current account available to the shared page layout."""
    return {"current_account": current_user()}


def sign_in_directly():
    """Start locally in the staff organization with the largest student roster."""
    with get_db() as db:
        user = db.execute(
            """SELECT staff.id, staff.auth_version
               FROM users AS staff
               LEFT JOIN users AS students
                 ON students.org_id = staff.org_id
                AND students.role = 'student'
               WHERE staff.role IN ('teacher', 'manager', 'admin', 'super_admin')
               GROUP BY staff.id
               ORDER BY COUNT(students.id) DESC, staff.id
               LIMIT 1"""
        ).fetchone()
    if not user:
        return False
    session.clear()
    session["user_id"] = user["id"]
    session["auth_version"] = user["auth_version"]
    return True


@app.route("/")
def index():
    """Open the attendance page directly when local direct-open mode is enabled."""
    if current_user() or (DIRECT_OPEN_MODE and sign_in_directly()):
        return redirect(url_for("take_attendance"))
    return redirect(url_for("login"))


@app.route("/login", methods=["GET", "POST"])
def login():
    """Sign in an organization member or super administrator."""
    if request.method == "GET" and DIRECT_OPEN_MODE and sign_in_directly():
        return redirect(url_for("take_attendance"))
    if request.method == "POST":
        org_type = request.form.get("org_type", "")
        identifier = request.form.get("user_id_number", "").strip()
        password = request.form.get("password", "")
        with get_db() as db:
            user = db.execute(
                """SELECT users.*, organizations.org_type FROM users
                   LEFT JOIN organizations ON organizations.id = users.org_id
                   WHERE users.user_id_number = ?""",
                (identifier,),
            ).fetchone()
        valid_type = org_type in LOGIN_ORG_TYPES and user and (
            user["role"] == "super_admin" or user["org_type"] == org_type
        )
        if user and valid_type and check_password_hash(user["password"], password):
            session.clear()
            session["user_id"] = user["id"]
            session["auth_version"] = user["auth_version"]
            if user["must_change_password"]:
                return redirect(url_for("change_password"))
            return redirect(url_for("dashboard" if user["role"] in
                                    ("teacher", "manager", "admin", "super_admin")
                                    else "my_attendance"))
        flash("Invalid Login", "danger")
    return render_template("login.html", org_types=LOGIN_ORG_TYPES)


@app.route("/logout")
def logout():
    """End the current session."""
    session.clear()
    return redirect(url_for("login"))


@app.route("/change-password", methods=["GET", "POST"])
@login_required
def change_password():
    """Set a personal password after using a temporary or expired credential."""
    user = current_user()
    if not user["must_change_password"]:
        return redirect(url_for("dashboard" if user["role"] in
                                ("teacher", "manager", "admin", "super_admin")
                                else "my_attendance"))
    if request.method == "POST":
        password = request.form.get("password", "")
        confirm_password = request.form.get("confirm_password", "")
        if len(password) < 12:
            flash("Choose a password with at least 12 characters.", "danger")
        elif password != confirm_password:
            flash("Passwords do not match.", "danger")
        elif check_password_hash(user["password"], password):
            flash("Choose a password different from your current password.", "danger")
        else:
            next_auth_version = user["auth_version"] + 1
            with get_db() as db:
                db.execute(
                    """UPDATE users
                       SET password = ?, must_change_password = 0, auth_version = ?
                       WHERE id = ?""",
                    (generate_password_hash(password), next_auth_version, user["id"]),
                )
            session["auth_version"] = next_auth_version
            flash("Your password has been updated.", "success")
            return redirect(url_for("dashboard" if user["role"] in
                                    ("teacher", "manager", "admin", "super_admin")
                                    else "my_attendance"))
    return render_template("change_password.html")


@app.route("/student/register", methods=["GET", "POST"])
def student_register():
    """Register a student once and enroll their face for attendance checks."""
    if request.method == "POST":
        name = request.form.get("name", "").strip()
        identifier = request.form.get("user_id_number", "").strip()
        password = request.form.get("password", "")
        confirm_password = request.form.get("confirm_password", "")
        org_id = request.form.get("organization_id", type=int)
        photo_path = None
        try:
            if not all((name, identifier, password)):
                raise ValueError("Complete the student name, ID, and password.")
            if len(password) < 8:
                raise ValueError("Password must be at least 8 characters.")
            if password != confirm_password:
                raise ValueError("Passwords do not match.")
            with get_db() as db:
                db.execute("BEGIN IMMEDIATE")
                organization = db.execute(
                    "SELECT id FROM organizations WHERE id = ?", (org_id,)
                ).fetchone()
                if not organization:
                    raise ValueError("Select a valid organization.")
                already_registered = db.execute(
                    """SELECT 1 FROM users
                       WHERE lower(user_id_number) = lower(?)
                          OR (org_id = ? AND role = 'student'
                              AND lower(name) = lower(?))
                       LIMIT 1""",
                    (identifier, org_id, name),
                ).fetchone()
                if already_registered:
                    raise ValueError("Already Registered. Please Login")
                encoding = parse_face_descriptor(
                    request.form.get("face_descriptor")
                )
                descriptor = json.loads(encoding.decode("utf-8"))
                matching_id = find_matching_member_id(db, descriptor)
                if matching_id:
                    raise ValueError("Already Registered. Please Login")
                photo_path = save_member_photo(request.files.get("photo"))
                db.execute(
                    """INSERT INTO users
                       (name, user_id_number, password, role, org_id,
                        class_or_department, photo_path, face_encoding, created_at)
                       VALUES (?, ?, ?, 'student', ?, 'General', ?, ?, ?)""",
                    (name, identifier, generate_password_hash(password), org_id,
                     photo_path, encoding, date.today().isoformat()),
                )
            flash("Registration successful. Please log in.", "success")
            return redirect(url_for("student_login"))
        except ValueError as error:
            if photo_path:
                (ROOT / "static" / photo_path).unlink(missing_ok=True)
            flash(str(error), "danger")
        except sqlite3.IntegrityError:
            if photo_path:
                (ROOT / "static" / photo_path).unlink(missing_ok=True)
            flash("Already Registered. Please Login", "danger")
    with get_db() as db:
        organizations = db.execute(
            "SELECT id, org_name, org_type FROM organizations ORDER BY org_name COLLATE NOCASE"
        ).fetchall()
    return render_template("student_register.html", organizations=organizations)


@app.route("/student/login", methods=["GET", "POST"])
def student_login():
    """Sign in a student using their student ID and password."""
    if request.method == "POST":
        identifier = request.form.get("user_id_number", "").strip()
        password = request.form.get("password", "")
        with get_db() as db:
            user = db.execute(
                """SELECT id, password, must_change_password, auth_version FROM users
                   WHERE lower(user_id_number) = lower(?) AND role = 'student'""",
                (identifier,),
            ).fetchone()
        if user and check_password_hash(user["password"], password):
            session.clear()
            session["user_id"] = user["id"]
            session["auth_version"] = user["auth_version"]
            if user["must_change_password"]:
                return redirect(url_for("change_password"))
            return redirect(url_for("student_list"))
        flash("Invalid Login", "danger")
    return render_template("student_login.html")


@app.route("/student/logout")
def student_logout():
    """Switch student accounts and return to the student login page."""
    session.clear()
    return redirect(url_for("student_login"))


@app.route("/student/home")
@student_required
def student_home():
    return redirect(url_for("student_list"))


@app.route("/student/list")
@student_required
def student_list():
    """List the students enrolled in the signed-in student's organization."""
    user = current_user()
    with get_db() as db:
        students = db.execute(
            """SELECT id, name, user_id_number FROM users
               WHERE org_id = ? AND role = 'student'
               ORDER BY name COLLATE NOCASE""",
            (user["org_id"],),
        ).fetchall()
    return render_template("student_list.html", students=students)


@app.route("/student/attendance/<int:student_id>")
@student_required
def student_attendance(student_id):
    """Open the camera page for a selected student in the same organization."""
    user = current_user()
    with get_db() as db:
        student = db.execute(
            """SELECT id, name, user_id_number FROM users
               WHERE id = ? AND org_id = ? AND role = 'student'
                 AND face_encoding IS NOT NULL""",
            (student_id, user["org_id"]),
        ).fetchone()
        if not student:
            abort(404)
        record = db.execute(
            """SELECT date, time, status FROM attendance
               WHERE user_id = ? AND date = ?""",
            (student_id, date.today().isoformat()),
        ).fetchone()
    return render_template(
        "student_attendance.html", student=student, record=record,
        today=date.today().isoformat(),
    )


@app.post("/api/student/attendance/mark")
def mark_student_attendance():
    """Match the live face to the selected student before recording attendance."""
    user = current_user()
    if not user:
        return jsonify(error="Please log in to continue."), 401
    if user["role"] != "student":
        return jsonify(error="This action is available to student accounts only."), 403
    payload = request.get_json(silent=True) or {}
    student_id = payload.get("student_id")
    if not isinstance(student_id, int) or isinstance(student_id, bool):
        return jsonify(error="Invalid student."), 400
    try:
        encoding = parse_face_descriptor(
            json.dumps(payload.get("face_descriptor"))
        )
    except ValueError as error:
        return jsonify(error=str(error)), 400
    descriptor = json.loads(encoding.decode("utf-8"))
    with get_db() as db:
        student = db.execute(
            """SELECT face_encoding FROM users
               WHERE id = ? AND org_id = ? AND role = 'student'""",
            (student_id, user["org_id"]),
        ).fetchone()
        if not student or not student["face_encoding"]:
            return jsonify(error="Student not found or face is not enrolled."), 404
        registered_descriptor = decode_face_descriptor(student["face_encoding"])
        if registered_descriptor is None:
            return jsonify(error="Student face enrollment is invalid."), 409
        distance = math.sqrt(sum(
            (left - right) ** 2
            for left, right in zip(descriptor, registered_descriptor)
        ))
        if distance > FACE_MATCH_THRESHOLD:
            return jsonify(error="Face does not match the selected student."), 403
    marked, status, stamp = mark_attendance(student_id, user["org_id"])
    return jsonify(
        ok=True, marked=marked, status=status, date=date.today().isoformat(),
        time=stamp,
        message=None if marked else "Already Marked Present Today",
    )


@app.route("/register_org", methods=["GET", "POST"])
def register_org():
    """Create an organization and its first staff administrator."""
    if request.method == "POST":
        org_name = request.form.get("org_name", "").strip()
        org_type = request.form.get("org_type", "")
        address = request.form.get("address", "").strip()
        admin_name = request.form.get("admin_name", "").strip()
        email = request.form.get("admin_email", "").strip()
        identifier = request.form.get("user_id_number", "").strip()
        password = request.form.get("password", "")
        if not all((org_name, admin_name, email, identifier, password)):
            flash("Please complete all required fields.", "danger")
        elif org_type not in ORG_TYPES:
            flash("Please select a valid organization type.", "danger")
        elif len(password) < 8:
            flash("Choose a password with at least 8 characters.", "danger")
        else:
            try:
                with get_db() as db:
                    db.execute("BEGIN IMMEDIATE")
                    existing_admin_id = db.execute(
                        "SELECT 1 FROM users WHERE lower(user_id_number) = lower(?)",
                        (identifier,),
                    ).fetchone()
                    if existing_admin_id:
                        raise ValueError("That user ID number is already in use.")
                    existing_org = db.execute(
                        """SELECT id FROM organizations
                           WHERE lower(org_name) = lower(?) AND org_type = ?""",
                        (org_name, org_type),
                    ).fetchone()
                    if existing_org:
                        existing_admin = db.execute(
                            """SELECT 1 FROM users
                               WHERE org_id IN (
                                   SELECT id FROM organizations
                                   WHERE lower(org_name) = lower(?) AND org_type = ?
                               )
                               AND role = 'admin'
                               LIMIT 1""",
                            (org_name, org_type),
                        ).fetchone()
                        if existing_admin:
                            raise ValueError(
                                "This organization already has an Admin account. "
                                "Please use Sign in instead."
                            )
                        org_id = existing_org["id"]
                        db.execute(
                            "UPDATE organizations SET address = ?, admin_email = ? WHERE id = ?",
                            (address, email, org_id),
                        )
                    else:
                        cursor = db.execute(
                            """INSERT INTO organizations
                               (org_name, org_type, address, admin_email)
                               VALUES (?, ?, ?, ?)""",
                            (org_name, org_type, address, email),
                        )
                        org_id = cursor.lastrowid
                    db.execute(
                        """INSERT INTO users
                           (name, user_id_number, password, role, org_id, created_at)
                           VALUES (?, ?, ?, 'admin', ?, ?)""",
                        (admin_name, identifier, generate_password_hash(password),
                         org_id, date.today().isoformat()),
                    )
                flash("Organization created. You can now sign in.", "success")
                return redirect(url_for("login"))
            except ValueError as error:
                flash(str(error), "danger")
            except sqlite3.IntegrityError:
                flash("That user ID number is already in use.", "danger")
    return render_template("register_org.html", org_types=ORG_TYPES)


@app.route("/dashboard")
@staff_required
def dashboard():
    """Show today's attendance summary and member percentages."""
    user = current_user()
    org_id = staff_org_id(user)
    if org_id is None and user["role"] != "super_admin":
        flash("This staff account is not linked to an organization.", "danger")
        return redirect(url_for("login"))
    if org_id is not None:
        ensure_today_absences(org_id)
    elif user["role"] == "super_admin":
        with get_db() as db:
            all_org_ids = db.execute("SELECT id FROM organizations").fetchall()
        for organization in all_org_ids:
            ensure_today_absences(organization["id"])
    today = date.today().isoformat()
    condition = "1 = 1" if user["role"] == "super_admin" and org_id is None else "users.org_id = ?"
    params = [] if user["role"] == "super_admin" and org_id is None else [org_id]
    with get_db() as db:
        counts = db.execute(
            """SELECT COUNT(*) AS total,
                      SUM(CASE WHEN attendance.status = 'Present' THEN 1 ELSE 0 END) AS present,
                      SUM(CASE WHEN attendance.status = 'Absent' THEN 1 ELSE 0 END) AS absent,
                      SUM(CASE WHEN attendance.status = 'Late' THEN 1 ELSE 0 END) AS late
               FROM users LEFT JOIN attendance
                 ON attendance.user_id = users.id AND attendance.date = ?
               WHERE """ + condition + " AND users.role IN ('student', 'employee', 'staff')",
            [today] + params,
        ).fetchone()
        records = db.execute(
            """SELECT users.*, attendance.time, attendance.status,
                      organizations.org_name
               FROM users LEFT JOIN attendance
                 ON attendance.user_id = users.id AND attendance.date = ?
               LEFT JOIN organizations ON organizations.id = users.org_id
               WHERE """ + condition + " AND users.role IN ('student', 'employee', 'staff')"
               " ORDER BY organizations.org_name, users.name",
            [today] + params,
        ).fetchall()
        percentage_rows = db.execute(
            """SELECT users.id, users.name, users.user_id_number, users.class_or_department,
                      organizations.org_name,
                      COUNT(attendance.id) AS total_days,
                      SUM(CASE WHEN attendance.status IN ('Present', 'Late') THEN 1 ELSE 0 END)
                        AS attended_days
               FROM users LEFT JOIN attendance ON attendance.user_id = users.id
               LEFT JOIN organizations ON organizations.id = users.org_id
               WHERE """ + condition + " AND users.role IN ('student', 'employee', 'staff')"
               " GROUP BY users.id ORDER BY organizations.org_name, users.name",
            params,
        ).fetchall()
        organizations = db.execute("SELECT id, org_name FROM organizations ORDER BY org_name").fetchall() \
            if user["role"] == "super_admin" else []
    percentages = [
        dict(row, percentage=round(100 * row["attended_days"] / row["total_days"])
             if row["total_days"] else 0)
        for row in percentage_rows
    ]
    return render_template(
        "dashboard.html", counts=counts, records=records,
        percentages=percentages, today=today, org_id=org_id,
        organizations=organizations,
    )


@app.route("/add_member", methods=["GET", "POST"])
@staff_required
def add_member():
    """Create a student or employee account with an enrolled face photo."""
    user = current_user()
    org_id = staff_org_id(user)
    if org_id is None:
        flash("Select an organization from the dashboard before adding a member.", "warning")
        return redirect(url_for("dashboard"))
    with get_db() as db:
        organization = db.execute(
            "SELECT id, org_name FROM organizations WHERE id = ?", (org_id,)
        ).fetchone()
    if not organization:
        flash("Organization not found.", "danger")
        return redirect(url_for("dashboard"))
    if request.method == "POST":
        name = request.form.get("name", "").strip()
        identifier = request.form.get("user_id_number", "").strip()
        mobile_number = request.form.get("mobile_number", "").strip()
        role = "Student"
        department = "General"
        password = identifier + "@student"
        photo_path = None
        try:
            if not all((name, identifier, mobile_number)):
                raise ValueError("Complete the student ID, name, and mobile number.")
            with get_db() as db:
                db.execute("BEGIN IMMEDIATE")
                if db.execute(
                    "SELECT 1 FROM users WHERE lower(user_id_number) = lower(?)",
                    (identifier,),
                ).fetchone():
                    raise ValueError(
                        "This ID already exists. Please use Take Attendance, not Add Member."
                    )
                encoding = parse_face_descriptor(request.form.get("face_descriptor"))
                descriptor = json.loads(encoding.decode("utf-8"))
                existing_id = find_matching_member_id(db, descriptor)
                if existing_id:
                    raise ValueError(
                        "This face is already registered with ID {}.".format(existing_id)
                    )
                photo_path = save_member_photo(request.files.get("photo"))
                db.execute(
                    """INSERT INTO users
                       (name, user_id_number, password, role, org_id,
                        class_or_department, mobile_number, photo_path,
                        face_encoding, created_at)
                       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)""",
                    (name, identifier, generate_password_hash(password),
                     role.lower(), org_id, department, mobile_number,
                     photo_path, encoding, date.today().isoformat()),
                )
            flash("Member added successfully.", "success")
            return redirect(url_for("add_member", org_id=org_id))
        except ValueError as error:
            if photo_path:
                (ROOT / "static" / photo_path).unlink(missing_ok=True)
            flash(str(error), "danger")
        except sqlite3.IntegrityError:
            if photo_path:
                (ROOT / "static" / photo_path).unlink(missing_ok=True)
            flash("This ID already exists. Please use Take Attendance, not Add Member.", "danger")
    with get_db() as db:
        students = db.execute(
            """SELECT id, name, user_id_number, mobile_number, photo_path
               FROM users
               WHERE org_id = ? AND role = 'student'
               ORDER BY name COLLATE NOCASE""",
            (org_id,),
        ).fetchall()
    return render_template(
        "add_member.html", org_id=org_id, organization=organization,
        roles=ALLOWED_ROLES, no_face_message=NO_FACE_MESSAGE,
        students=students,
    )


@app.get("/teams")
@staff_required
def teams():
    """Show an at-a-glance directory for the current organization's team."""
    user = current_user()
    org_id = staff_org_id(user)
    if org_id is None and user["role"] != "super_admin":
        flash("This staff account is not linked to an organization.", "danger")
        return redirect(url_for("dashboard"))

    today = date.today().isoformat()
    is_global_view = user["role"] == "super_admin" and org_id is None
    condition = "1 = 1" if is_global_view else "users.org_id = ?"
    params = [] if is_global_view else [org_id]
    with get_db() as db:
        organization = None if is_global_view else db.execute(
            "SELECT id, org_name FROM organizations WHERE id = ?", (org_id,)
        ).fetchone()
        members = db.execute(
            """SELECT users.id, users.name, users.user_id_number, users.role,
                      users.class_or_department, users.mobile_number, users.photo_path,
                      users.created_at, organizations.org_name,
                      today_attendance.status AS today_status,
                      COUNT(attendance.id) AS total_days,
                      SUM(CASE WHEN attendance.status IN ('Present', 'Late') THEN 1 ELSE 0 END)
                        AS attended_days
               FROM users
               LEFT JOIN organizations ON organizations.id = users.org_id
               LEFT JOIN attendance AS today_attendance
                 ON today_attendance.user_id = users.id AND today_attendance.date = ?
               LEFT JOIN attendance ON attendance.user_id = users.id
               WHERE """ + condition + """ AND users.role IN ('student', 'employee', 'staff')
               GROUP BY users.id
               ORDER BY users.name COLLATE NOCASE""",
            [today] + params,
        ).fetchall()

    team_members = [
        dict(member,
             attendance_percentage=round(100 * member["attended_days"] / member["total_days"])
             if member["total_days"] else 0)
        for member in members
    ]
    return render_template(
        "teams.html", members=team_members, today=today,
        organization=organization, is_global_view=is_global_view,
    )


@app.get("/api/member_id/check")
@staff_required
def check_member_id():
    """Check the global member ID before browser-side photo validation."""
    identifier = request.args.get("user_id_number", "").strip()
    if not identifier:
        return jsonify(error="Enter an ID number first."), 400
    with get_db() as db:
        exists = db.execute(
            "SELECT 1 FROM users WHERE lower(user_id_number) = lower(?)",
            (identifier,),
        ).fetchone() is not None
    return jsonify(
        exists=exists,
        message=(
            "This ID already exists. Please use Take Attendance, not Add Member."
            if exists else None
        ),
    )


@app.route("/take_attendance")
@staff_required
def take_attendance():
    """Show the attendance grid and live camera view for an organization."""
    user = current_user()
    org_id = staff_org_id(user)
    if org_id is None:
        flash("Select an organization from the dashboard before starting the camera.", "warning")
        return redirect(url_for("dashboard"))
    with get_db() as db:
        organization = db.execute(
            "SELECT id, org_name FROM organizations WHERE id = ?", (org_id,)
        ).fetchone()
    if not organization:
        flash("Organization not found.", "danger")
        return redirect(url_for("dashboard"))
    ensure_today_absences(org_id)
    today = date.today()
    month_value = request.args.get("month", today.strftime("%Y-%m"))
    try:
        selected_month = datetime.strptime(month_value, "%Y-%m").date().replace(day=1)
        month_offset = (today.year - selected_month.year) * 12 + today.month - selected_month.month
        if month_offset < 0 or month_offset >= 12:
            raise ValueError("Selected month is outside the available range.")
    except ValueError:
        selected_month = today.replace(day=1)
    next_month = (
        selected_month.replace(year=selected_month.year + 1, month=1)
        if selected_month.month == 12
        else selected_month.replace(month=selected_month.month + 1)
    )
    date_columns = []
    for day_number in range(17, 32):
        try:
            column_date = selected_month.replace(day=day_number)
        except ValueError:
            column_date = None
        date_columns.append({
            "label": "{:02d}".format(day_number),
            "date": column_date.isoformat() if column_date else "",
        })
    date_columns.append({"label": "01", "date": next_month.isoformat()})
    if selected_month == today.replace(day=1) and not any(
        column["date"] == today.isoformat() for column in date_columns
    ):
        date_columns.insert(0, {
            "label": "{:02d}".format(today.day),
            "date": today.isoformat(),
        })
    grid_start_date = min(
        column["date"] for column in date_columns if column["date"]
    )

    with get_db() as db:
        marked = db.execute(
            """SELECT users.id AS user_id, users.name, users.user_id_number,
                      users.class_or_department,
                      users.photo_path, attendance.time, attendance.status
               FROM attendance JOIN users ON users.id = attendance.user_id
               WHERE attendance.org_id = ? AND attendance.date = ?
                 AND attendance.status IN ('Present', 'Late')
               ORDER BY attendance.time DESC""",
            (org_id, today.isoformat()),
        ).fetchall()
        students = db.execute(
            """SELECT id, name, user_id_number, photo_path
               FROM users WHERE org_id = ? AND role = 'student'
               ORDER BY CASE WHEN lower(name) LIKE '%amrutha%' THEN 0 ELSE 1 END,
                        name COLLATE NOCASE""",
            (org_id,),
        ).fetchall()
        attendance_rows = db.execute(
            """SELECT attendance.user_id, attendance.date, attendance.time,
                      attendance.status
               FROM attendance
               JOIN users ON users.id = attendance.user_id
               WHERE attendance.org_id = ? AND users.role = 'student'
                 AND attendance.date >= ? AND attendance.date <= ?""",
            (
                org_id,
                grid_start_date,
                next_month.isoformat(),
            ),
        ).fetchall()
        history = db.execute(
            """SELECT users.id AS user_id, users.name, users.user_id_number,
                      users.photo_path, attendance.date, attendance.time,
                      attendance.status
               FROM attendance
               JOIN users ON users.id = attendance.user_id
               WHERE attendance.org_id = ? AND users.role = 'student'
               ORDER BY attendance.date DESC, attendance.time DESC, users.name COLLATE NOCASE""",
            (org_id,),
        ).fetchall()

    attendance_by_date = {
        (row["user_id"], row["date"]): row for row in attendance_rows
    }
    grid_students = []
    for student in students:
        cells = []
        for column in date_columns:
            record = attendance_by_date.get((student["id"], column["date"]))
            cells.append({
                "date": column["date"],
                "status": record["status"] if record else "",
                "time": record["time"] if record else "",
            })
        grid_students.append({
            "id": student["id"],
            "name": student["name"],
            "user_id_number": student["user_id_number"],
            "photo_path": student["photo_path"],
            "cells": cells,
        })

    month_options = []
    for offset in range(12):
        month_index = today.year * 12 + today.month - 1 - offset
        option_date = date(month_index // 12, month_index % 12 + 1, 1)
        month_options.append({
            "value": option_date.strftime("%Y-%m"),
            "label": option_date.strftime("%B %Y"),
        })
    return render_template(
        "take_attendance.html", org_id=org_id, organization=organization,
        marked=marked, students=grid_students, history=history,
        date_columns=date_columns, month_options=month_options,
        selected_month=selected_month.strftime("%Y-%m"), today=today,
    )


@app.get("/api/face_members")
@staff_required
def face_members():
    """Return only the selected organization's enrolled face descriptors."""
    user = current_user()
    org_id = staff_org_id(user)
    if org_id is None:
        return jsonify(error="Select an organization first."), 400
    with get_db() as db:
        rows = db.execute(
            """SELECT id, name, user_id_number, face_encoding FROM users
               WHERE org_id = ? AND role IN ('student', 'employee', 'staff')
               AND face_encoding IS NOT NULL""",
            (org_id,),
        ).fetchall()
    members = []
    for row in rows:
        descriptor = decode_face_descriptor(row["face_encoding"])
        if descriptor is None:
            continue
        members.append({
            "id": row["id"],
            "name": row["name"],
            "identifier": row["user_id_number"],
            "descriptor": descriptor,
        })
    return jsonify(org_id=org_id, members=members)


@app.post("/api/attendance/mark")
@staff_required
def mark_recognized_attendance():
    """Mark a browser-recognized member within the staff member's organization."""
    user = current_user()
    payload = request.get_json(silent=True) or {}
    member_id = payload.get("user_id")
    if not isinstance(member_id, int) or isinstance(member_id, bool):
        return jsonify(error="Invalid member."), 400
    if user["role"] == "super_admin":
        org_id = payload.get("org_id")
        if not isinstance(org_id, int) or isinstance(org_id, bool):
            return jsonify(error="Select an organization first."), 400
    else:
        org_id = user["org_id"]
    if org_id is None:
        return jsonify(error="This account is not linked to an organization."), 400
    with get_db() as db:
        member = db.execute(
            """SELECT id FROM users
               WHERE id = ? AND org_id = ? AND role IN ('student', 'employee', 'staff')
                 AND face_encoding IS NOT NULL""",
            (member_id, org_id),
        ).fetchone()
    if not member:
        return jsonify(error="Member not found in this organization."), 404
    marked, status, stamp = mark_attendance(member_id, org_id)
    return jsonify(
        ok=True,
        marked=marked,
        status=status,
        time=stamp,
        date=date.today().isoformat(),
        message=None if marked else "Already Marked Present Today",
    )


@app.route("/camera/status")
@staff_required
def camera_status():
    """Return today's marked attendance for the live page."""
    user = current_user()
    org_id = staff_org_id(user)
    if org_id is None:
        return jsonify(error="Select an organization first."), 400
    with get_db() as db:
        rows = db.execute(
            """SELECT users.id AS user_id, users.name, users.user_id_number,
                      users.class_or_department,
                      users.photo_path, attendance.time, attendance.status
               FROM attendance JOIN users ON users.id = attendance.user_id
               WHERE attendance.org_id = ? AND attendance.date = ?
                 AND attendance.status IN ('Present', 'Late')
               ORDER BY attendance.time DESC""",
            (org_id, date.today().isoformat()),
        ).fetchall()
    members = [
        {
            "user_id": row["user_id"],
            "name": row["name"],
            "id": row["user_id_number"],
            "department": row["class_or_department"],
            "photo": url_for("static", filename=row["photo_path"]) if row["photo_path"] else "",
            "time": row["time"] or "—",
            "status": row["status"],
        }
        for row in rows
    ]
    return jsonify(members=members)


@app.route("/report")
@staff_required
def report():
    """Show a date and department filtered attendance report."""
    user = current_user()
    org_id = staff_org_id(user)
    selected_date = request.args.get("date", date.today().isoformat())
    try:
        datetime.strptime(selected_date, "%Y-%m-%d")
    except ValueError:
        selected_date = date.today().isoformat()
    status = request.args.get("status", "All")
    if status not in ("All", "Present", "Absent", "Late"):
        status = "All"
    department = request.args.get("department", "")
    condition = "1 = 1" if user["role"] == "super_admin" and org_id is None else "users.org_id = ?"
    params = [] if user["role"] == "super_admin" and org_id is None else [org_id]
    with get_db() as db:
        has_date_records = db.execute(
            """SELECT 1 FROM attendance
               JOIN users ON users.id = attendance.user_id
               WHERE attendance.date = ? AND """ + condition
            + " AND users.role IN ('student', 'employee', 'staff') LIMIT 1",
            [selected_date] + params,
        ).fetchone() is not None
        departments = db.execute(
            "SELECT DISTINCT class_or_department FROM users WHERE " + condition
            + " AND role IN ('student', 'employee', 'staff') AND class_or_department != '' ORDER BY class_or_department",
            params,
        ).fetchall()
        query = """SELECT users.name, users.user_id_number, users.class_or_department,
                          users.photo_path, organizations.org_name,
                          attendance.time, attendance.status
                   FROM users JOIN attendance ON attendance.user_id = users.id
                     AND attendance.date = ?
                   LEFT JOIN organizations ON organizations.id = users.org_id
                   WHERE """ + condition + " AND users.role IN ('student', 'employee', 'staff')"
        query_params = [selected_date] + params
        if department:
            query += " AND users.class_or_department = ?"
            query_params.append(department)
        if status != "All":
            query += " AND attendance.status = ?"
            query_params.append(status)
        query += " ORDER BY organizations.org_name, users.name"
        records = db.execute(query, query_params).fetchall()
        organizations = db.execute("SELECT id, org_name FROM organizations ORDER BY org_name").fetchall() \
            if user["role"] == "super_admin" else []
    return render_template(
        "report.html", records=records, departments=departments,
        selected_date=selected_date, selected_status=status,
        selected_department=department, org_id=org_id,
        organizations=organizations, has_date_records=has_date_records,
    )


@app.route("/timesheets")
@staff_required
def timesheets():
    """Show the supplied sample timesheet preview."""
    return render_template("timesheets.html", active_page="timesheets")


@app.route("/activity")
@staff_required
def activity():
    """Show the supplied sample activity preview."""
    return render_template("activity.html", active_page="activity")


@app.route("/download_csv")
@staff_required
def download_csv():
    """Download the currently filtered attendance report as CSV."""
    user = current_user()
    org_id = staff_org_id(user)
    selected_date = request.args.get("date", date.today().isoformat())
    try:
        datetime.strptime(selected_date, "%Y-%m-%d")
    except ValueError:
        selected_date = date.today().isoformat()
    status = request.args.get("status", "All")
    if status not in ("All", "Present", "Absent", "Late"):
        status = "All"
    department = request.args.get("department", "")
    condition = "1 = 1" if user["role"] == "super_admin" and org_id is None else "users.org_id = ?"
    params = [selected_date]
    if not (user["role"] == "super_admin" and org_id is None):
        params.append(org_id)
    query = """SELECT organizations.org_name, users.name, users.user_id_number,
                      users.class_or_department, attendance.time, attendance.status
               FROM users JOIN attendance ON attendance.user_id = users.id
                 AND attendance.date = ?
               LEFT JOIN organizations ON organizations.id = users.org_id
               WHERE """ + condition + " AND users.role IN ('student', 'employee', 'staff')"
    if department:
        query += " AND users.class_or_department = ?"
        params.append(department)
    if status in ("Present", "Absent", "Late"):
        query += " AND attendance.status = ?"
        params.append(status)
    query += " ORDER BY organizations.org_name, users.name"
    with get_db() as db:
        rows = db.execute(query, params).fetchall()
    output = io.StringIO()
    writer = csv.writer(output)
    writer.writerow(["Organization", "Name", "ID Number", "Class / Department", "Time", "Status"])
    for row in rows:
        writer.writerow([row["org_name"], row["name"], row["user_id_number"],
                         row["class_or_department"], row["time"], row["status"]])
    return send_file(
        io.BytesIO(output.getvalue().encode("utf-8-sig")),
        mimetype="text/csv",
        as_attachment=True,
        download_name="smartattend-{}.csv".format(selected_date),
    )


@app.route("/my_attendance")
@login_required
def my_attendance():
    """Show the signed-in member's attendance history and percentage."""
    user = current_user()
    if user["role"] in ("teacher", "manager", "admin", "super_admin"):
        return redirect(url_for("dashboard"))
    if user["org_id"]:
        ensure_today_absences(user["org_id"])
    with get_db() as db:
        records = db.execute(
            """SELECT date, time, status FROM attendance
               WHERE user_id = ? ORDER BY date DESC, time DESC""",
            (user["id"],),
        ).fetchall()
    today = date.today().isoformat()
    today_record = next(
        (row for row in records if row["date"] == today),
        None,
    )
    total = len(records)
    attended = sum(row["status"] in ("Present", "Late") for row in records)
    percentage = round(100 * attended / total) if total else 0
    return render_template(
        "my_attendance.html", records=records, total=total,
        attended=attended, percentage=percentage, today=today,
        today_record=today_record,
    )


@app.route("/admin/users")
@staff_required
def admin_users():
    """List all accounts for a super administrator to manage."""
    user = current_user()
    if user["role"] != "super_admin":
        flash("Only the super administrator can manage all users.", "danger")
        return redirect(url_for("dashboard"))
    with get_db() as db:
        users = db.execute(
            """SELECT users.id, users.name, users.user_id_number, users.role,
                      users.class_or_department, organizations.org_name
               FROM users LEFT JOIN organizations ON organizations.id = users.org_id
               ORDER BY organizations.org_name, users.name"""
        ).fetchall()
    return render_template("admin_users.html", users=users)


@app.post("/admin/users/<int:user_id>/delete")
@staff_required
def delete_user(user_id):
    """Delete an account and its attendance records as a super administrator."""
    if current_user()["role"] != "super_admin":
        flash("Only the super administrator can manage all users.", "danger")
        return redirect(url_for("dashboard"))
    if user_id == current_user()["id"]:
        flash("You cannot delete the account you are currently using.", "danger")
        return redirect(url_for("admin_users"))
    with get_db() as db:
        target = db.execute(
            "SELECT id, photo_path FROM users WHERE id = ?", (user_id,)
        ).fetchone()
        if target:
            db.execute("DELETE FROM attendance WHERE user_id = ?", (user_id,))
            db.execute("DELETE FROM users WHERE id = ?", (user_id,))
    if target and target["photo_path"]:
        path = (ROOT / "static" / target["photo_path"]).resolve()
        if path.parent == PHOTO_DIR.resolve() and path.exists():
            path.unlink()
    flash("User account deleted.", "success")
    return redirect(url_for("admin_users"))


@app.errorhandler(413)
def file_too_large(_error):
    """Show a friendly message when an uploaded photo is too large."""
    flash("Photo is too large. Please upload an image under 8 MB.", "danger")
    return redirect(url_for("add_member"))


init_db()

if __name__ == "__main__":
    app.run(host="127.0.0.1", port=5000, debug=False, threaded=True)
