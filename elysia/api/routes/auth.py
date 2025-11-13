from fastapi import APIRouter, HTTPException
from pydantic import BaseModel, EmailStr
import bcrypt
import uuid
import os, json, hmac, hashlib, base64
from datetime import datetime, timedelta

from ..core.log import logger

router = APIRouter()

# In-memory user store placeholder until real DB/Prisma integration
# Structure: users_by_email[email] = {"user_id", "tenant_id", "hashed_password", "role"}
_users_by_email: dict[str, dict] = {}

# Secret for JWT signing (HS256). In production load from env/secret manager.
JWT_SECRET = os.getenv("JWT_SECRET", "dev-insecure-secret-change-me")
JWT_EXP_HOURS = 1


def _b64url(data: bytes) -> str:
    return base64.urlsafe_b64encode(data).rstrip(b"=").decode("utf-8")


def create_jwt(payload: dict) -> str:
    header = {"alg": "HS256", "typ": "JWT"}
    header_b64 = _b64url(json.dumps(header, separators=(',', ':')).encode())
    payload_b64 = _b64url(json.dumps(payload, separators=(',', ':')).encode())
    signing_input = f"{header_b64}.{payload_b64}".encode()
    signature = hmac.new(JWT_SECRET.encode(), signing_input, hashlib.sha256).digest()
    sig_b64 = _b64url(signature)
    return f"{header_b64}.{payload_b64}.{sig_b64}"


class RegisterRequest(BaseModel):
    email: EmailStr
    password: str


class RegisterResponse(BaseModel):
    message: str
    tenant_id: str
    user_id: str


class LoginRequest(BaseModel):
    email: EmailStr
    password: str


class LoginResponse(BaseModel):
    access_token: str
    token_type: str = "bearer"
    expires_in: int


@router.post("/register", response_model=RegisterResponse)
async def register(request: RegisterRequest):
    """
    Register a new tenant and admin user.
    
    Args:
        request: RegisterRequest containing email and password
        
    Returns:
        RegisterResponse with success message and created IDs
    """
    try:
        # Reject if already exists (in-memory check)
        if request.email in _users_by_email:
            raise HTTPException(status_code=400, detail="User already exists")

        hashed_password = bcrypt.hashpw(
            request.password.encode('utf-8'),
            bcrypt.gensalt()
        ).decode('utf-8')

        tenant_id = str(uuid.uuid4())
        user_id = str(uuid.uuid4())

        # Store in in-memory map (placeholder for Prisma create)
        _users_by_email[request.email] = {
            "user_id": user_id,
            "tenant_id": tenant_id,
            "hashed_password": hashed_password,
            "role": "ADMIN",  # First user -> ADMIN
        }

        logger.info(f"User registered successfully: {request.email}")

        return RegisterResponse(
            message="User registered successfully",
            tenant_id=tenant_id,
            user_id=user_id,
        )
    except HTTPException:
        raise
    except Exception as e:
        logger.error(f"Registration failed: {str(e)}")
        raise HTTPException(status_code=500, detail="Registration failed")


@router.post("/login", response_model=LoginResponse)
async def login(request: LoginRequest):
    """Authenticate user and return JWT containing userId, tenantId, role."""
    try:
        record = _users_by_email.get(request.email)
        if not record:
            # Placeholder for: user = await prisma.user.find_unique(...)
            raise HTTPException(status_code=401, detail="Invalid email or password")

        if not bcrypt.checkpw(request.password.encode('utf-8'), record["hashed_password"].encode('utf-8')):
            raise HTTPException(status_code=401, detail="Invalid email or password")

        exp = datetime.utcnow() + timedelta(hours=JWT_EXP_HOURS)
        payload = {
            "sub": record["user_id"],
            "userId": record["user_id"],
            "tenantId": record["tenant_id"],
            "role": record["role"],
            "exp": int(exp.timestamp()),
            "iat": int(datetime.utcnow().timestamp()),
        }
        token = create_jwt(payload)
        return LoginResponse(access_token=token, expires_in=int(JWT_EXP_HOURS * 3600))
    except HTTPException:
        raise
    except Exception as e:
        logger.error(f"Login error: {e}")
        raise HTTPException(status_code=500, detail="Login failed")

# Notes / TODOs:
# - Replace in-memory store with Prisma queries.
# - Persist hashed password & role in DB.
# - Rotate / secure JWT secret.
# - Consider refresh tokens & revoke logic.
# - Add rate limiting / lockout on repeated failures.
