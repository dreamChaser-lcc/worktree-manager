@echo off
rem Starts CodeBuddy under a supervisor that reports its real turn status to
rem Herdr (OSC 7501) from the state the CodeBuddy hooks write.
node "%~dp0codebuddy-herdr-supervisor.js" %*
