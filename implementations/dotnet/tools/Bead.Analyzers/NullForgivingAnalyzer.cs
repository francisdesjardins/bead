using System.Collections.Immutable;
using Microsoft.CodeAnalysis;
using Microsoft.CodeAnalysis.CSharp;
using Microsoft.CodeAnalysis.CSharp.Syntax;
using Microsoft.CodeAnalysis.Diagnostics;

namespace Bead.Analyzers;

/// <summary>Refuses the null-forgiving operator, <c>value!</c>, in what it analyzes (decision 0007).</summary>
[DiagnosticAnalyzer(LanguageNames.CSharp)]
public sealed class NullForgivingAnalyzer : DiagnosticAnalyzer
{
    private static readonly DiagnosticDescriptor Rule = new(
        "BEAD001",
        "Null-forgiving operator",
        "Give the value a type that says it is there, or throw an UnreachableException where nothing can make it null",
        "Reliability",
        DiagnosticSeverity.Warning,
        isEnabledByDefault: true);

    /// <inheritdoc />
    public override ImmutableArray<DiagnosticDescriptor> SupportedDiagnostics
    {
        get
        {
            return [Rule];
        }
    }

    /// <inheritdoc />
    public override void Initialize(AnalysisContext context)
    {
        context.ConfigureGeneratedCodeAnalysis(GeneratedCodeAnalysisFlags.None);
        context.EnableConcurrentExecution();
        context.RegisterSyntaxNodeAction(
            (found) =>
            {
                found.ReportDiagnostic(Diagnostic.Create(Rule, ((PostfixUnaryExpressionSyntax)found.Node).OperatorToken.GetLocation()));
            },
            SyntaxKind.SuppressNullableWarningExpression);
    }
}
