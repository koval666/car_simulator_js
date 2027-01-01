@echo off
if not "%~1"=="" exit /b 1
call "%~dp0vps-test.cmd" --steady
exit /b %errorlevel%
